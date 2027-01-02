import type { Document } from '@gltf-transform/core';
import { type DensityRule, checkDensityCoverage, judgeDensity, reconcileDensity } from './density';
import { diskReader, listFiles } from './files';
import { type KtxInfo, type ReadFile, type TextureUse, checkRuntimePack } from './format';
import { type PartsConfig, checkParts } from './gates/parts';
import { type RigContract, checkRigStructure } from './gates/rig';
import { judgeTriangles, measureTriangles } from './gates/triangles';
import type { GltfJson } from './gltfJson';
import type { LodBand } from './lod';
import { checkMapStats } from './maps';
import { checkMaterialBindings, checkMaterialTextures } from './materials';
import {
  MANIFEST_NAME,
  ManifestError,
  type Manifest,
  type PackEntry,
  parseManifest,
  verifyFiles,
} from './manifest';
import { inspectRuntimeFolder, judgeRuntimeFolder } from './release';
import { checkDuplicateAtlases, checkSizes } from './size';

/** What the gates that read a pack's glTF JSON need to know about its target. */
export interface PackChecks {
  /** G3: the nodes under `Parts` and the LOD children each must have. */
  parts: PartsConfig;
  /** G2: the nodes worn together, whose triangles are added up per band. */
  composition: string[];
  /** The LOD bands that are measured and budgeted. */
  bands: readonly LodBand[];
  /** G5: the frozen rig. */
  rig: RigContract;
  /** G9: minimum texel density per material and band. */
  density: DensityRule[];
  /**
   * Target-specific gates on the glTF JSON (each lives in its own file under `gates/`). The second
   * argument is the pack as the loader decoded it and is present only at the `'pack'` stage (the tree
   * check); a target whose gates need it must fail when it is missing. `optimise` calls the hook once
   * on the float-weight intermediate with the stage `'intermediate'` and no document: gates calibrated
   * on the 8-bit pack run only at the `'pack'` stage.
   */
  extra?: (json: GltfJson, decoded?: Document, stage?: CheckStage) => string[];
}

export type CheckStage = 'pack' | 'intermediate';

/** G3, G2, G8 (bindings) and the structural half of G5 on glTF JSON; the same function runs at build time and in CI. */
export function checkPackStructure(
  json: GltfJson,
  checks: PackChecks,
  decoded?: Document,
  stage: CheckStage = 'pack',
): string[] {
  const counts = measureTriangles(json, checks.composition, checks.bands);
  return [
    ...checkParts(json, checks.parts),
    ...judgeTriangles(counts, checks.bands),
    ...checkMaterialBindings(json),
    ...checkRigStructure(json, checks.rig),
    ...(checks.extra?.(json, decoded, stage) ?? []),
  ];
}

const useName = (uses: ReadonlySet<TextureUse>) => [...uses].sort().join(' and ') || 'nothing';

/** The recorded G8 statistics, slot and KTX2 facts of one texture, against what the pack and the file say. */
function checkRecordedTexture(
  gltfPath: string,
  file: string,
  manifest: Manifest,
  uses: ReadonlySet<TextureUse>,
  info: KtxInfo | undefined,
): string[] {
  const entry = manifest.textures[file];
  if (!entry) return [`${gltfPath}: texture ${file} has no entry in the manifest`];
  const findings = checkMapStats(`texture ${file}`, entry.slot, entry);
  if (uses.size !== 1 || !uses.has(entry.slot)) {
    findings.push(
      `${gltfPath}: ${file} is recorded as a ${entry.slot} map but the pack uses it as ${useName(uses)}`,
    );
  }
  if (info) {
    const recorded = `${entry.width}x${entry.height}, ${entry.levels} mip levels, ${entry.model}`;
    const actual = `${info.width}x${info.height}, ${info.levels} mip levels, ${info.model}`;
    if (recorded !== actual) {
      findings.push(
        `${gltfPath}: the manifest records ${file} as ${recorded} but the file is ${actual}`,
      );
    }
  }
  return findings;
}

/**
 * Everything one pack has to pass. It never throws: a gate that cannot evaluate the pack (a
 * decoder, a table or a check that fails on data nobody foresaw) is a finding that names the pack
 * and the error, so one broken pack neither aborts the run nor passes unnoticed.
 */
async function checkPack(
  gltfPath: string,
  pack: PackEntry,
  manifest: Manifest,
  read: ReadFile,
  checksFor: (target: string) => Promise<PackChecks | undefined>,
): Promise<string[]> {
  const findings: string[] = [];
  const named = (message: string) => `${gltfPath}: ${message}`;
  try {
    const result = await checkRuntimePack(gltfPath, read);
    findings.push(...result.findings);
    // A glTF that is missing, not JSON or malformed leaves the list of files it uses incomplete,
    // so everything below would only repeat the failure already reported.
    if (!result.json) return findings;
    const listed = new Set(pack.files);
    for (const file of result.files) {
      if (!listed.has(file)) {
        findings.push(named(`uses ${file}, which its manifest entry does not list`));
      }
    }
    for (const file of pack.files) {
      if (!result.files.includes(file)) {
        findings.push(named(`its manifest entry lists ${file}, which the pack does not use`));
      }
    }
    for (const [file, uses] of result.uses) {
      findings.push(
        ...checkRecordedTexture(gltfPath, file, manifest, uses, result.textures.get(file)),
      );
    }
    const checks = await checksFor(pack.target);
    if (!checks) {
      findings.push(named(`no checks are defined for target "${pack.target}"`));
      return findings;
    }
    findings.push(
      ...checkPackStructure(result.json, checks, result.document ?? undefined).map(named),
      ...checkMaterialTextures(result.json).map(named),
      ...reconcileDensity(result.json, pack.density).map(named),
      ...judgeDensity(pack.density, checks.density).map(named),
      ...checkDensityCoverage(pack.density, checks.density).map(named),
    );
  } catch (error) {
    findings.push(named(`the checker could not evaluate this pack (${String(error)})`));
  }
  return findings;
}

/**
 * What `npm run assets:check` verifies inside the runtime folder: the hash chain, G1, G11, the
 * JSON-level character gates and the build's recorded G8 and G9 measurements. `generation` is false
 * when there is no manifest to judge (an empty folder, or files without one, or one that cannot be
 * read), it is not valid JSON, or it lists no pack: nothing in the folder is then a generation that
 * could stand in for a parked one. An entry that cannot be read is a finding, never an exception.
 */
async function checkRuntimeContents(
  root: string,
  checksFor: (target: string) => Promise<PackChecks | undefined>,
): Promise<{ findings: string[]; note?: string; generation: boolean }> {
  const read = diskReader(root);
  let manifestBytes: Uint8Array | null;
  try {
    manifestBytes = await read(MANIFEST_NAME);
  } catch (error) {
    return {
      findings: [`${MANIFEST_NAME} cannot be read (${(error as Error).message})`],
      generation: false,
    };
  }
  if (!manifestBytes) {
    let listed: Awaited<ReturnType<typeof listFiles>>;
    try {
      listed = await listFiles(root);
    } catch (error) {
      return {
        findings: [`the folder cannot be listed (${(error as Error).message})`],
        generation: false,
      };
    }
    // A link is something, even when it is all there is: a tree of links is not an empty tree.
    const others = [...listed.files.filter((file) => file !== MANIFEST_NAME), ...listed.odd].sort();
    if (others.length === 0) {
      return { findings: [], note: 'no runtime assets committed', generation: false };
    }
    const shown = others.slice(0, 5).join(', ');
    return {
      findings: [
        `runtime assets exist without a ${MANIFEST_NAME}: ${shown}${others.length > 5 ? ', ...' : ''}`,
      ],
      generation: false,
    };
  }
  let manifest: Manifest;
  try {
    manifest = parseManifest(new TextDecoder().decode(manifestBytes));
  } catch (error) {
    if (error instanceof ManifestError) return { findings: [error.message], generation: false };
    throw error;
  }

  const findings = [
    ...(await verifyFiles(root, manifest)),
    ...checkSizes(manifest),
    ...checkDuplicateAtlases(manifest),
  ];
  for (const [gltfPath, pack] of Object.entries(manifest.packs)) {
    findings.push(...(await checkPack(gltfPath, pack, manifest, read, checksFor)));
  }
  return { findings, generation: Object.keys(manifest.packs).length > 0 };
}

/**
 * Everything `npm run assets:check` verifies on the committed runtime assets, and what an unfinished
 * promotion left around them. A generation left next to the runtime folder, staged or parked, is
 * only called deletable when the folder passes every check and lists at least one pack; a link or a
 * file in the folder's place is reported without reading through it, and what was left next to it
 * is still listed.
 */
export async function checkRuntimeAssets(
  root: string,
  checksFor: (target: string) => Promise<PackChecks | undefined>,
): Promise<{ findings: string[]; note?: string }> {
  const folder = await inspectRuntimeFolder(root);
  if (folder.blocked !== null) return { findings: judgeRuntimeFolder(folder, false) };
  const contents = await checkRuntimeContents(root, checksFor);
  const valid = contents.generation && contents.findings.length === 0;
  const findings = [...judgeRuntimeFolder(folder, valid), ...contents.findings];
  return findings.length === 0 && contents.note !== undefined
    ? { findings, note: contents.note }
    : { findings };
}
