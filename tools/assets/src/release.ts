import { copyFile, cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { diskReader, listFiles } from './files';
import type { PackCheck } from './format';
import {
  type BuildRecord,
  MANIFEST_NAME,
  type Manifest,
  type PackResult,
  describePack,
  emptyManifest,
  mergePack,
  parseManifest,
  serialiseManifest,
} from './manifest';

/** The manifest in a runtime folder; an empty one when the folder has none yet. */
export async function readManifest(root: string): Promise<Manifest> {
  const bytes = await diskReader(root)(MANIFEST_NAME);
  return bytes ? parseManifest(new TextDecoder().decode(bytes)) : emptyManifest();
}

async function copyFileInto(from: string, to: string, file: string): Promise<void> {
  await mkdir(path.dirname(path.join(to, file)), { recursive: true });
  await copyFile(path.join(from, file), path.join(to, file));
}

export interface Assembly {
  manifest: Manifest;
  described: PackResult;
  /** Files an earlier version of the pack used that no pack uses now. */
  obsolete: string[];
}

/**
 * Lay out the runtime folder a promotion would leave behind in `tree`: everything already in
 * `base` plus the new pack from `out`, minus files no pack uses any more, with its manifest.
 * `base` is null for a pack that is only built and checked.
 */
export async function assembleTree(options: {
  out: string;
  tree: string;
  base: string | null;
  gltf: string;
  pack: PackCheck;
  record: BuildRecord;
}): Promise<Assembly> {
  const { out, tree, base, gltf, pack, record } = options;
  const described = await describePack(out, gltf, pack, record);
  const { manifest, obsolete } = mergePack(
    base ? await readManifest(base) : emptyManifest(),
    described,
  );
  await mkdir(tree, { recursive: true });
  if (base && (await listFiles(base)).files.length > 0) await cp(base, tree, { recursive: true });
  for (const file of Object.keys(described.files)) await copyFileInto(out, tree, file);
  for (const file of obsolete) await rm(path.join(tree, file), { force: true });
  await writeFile(path.join(tree, MANIFEST_NAME), serialiseManifest(manifest));
  return { manifest, described, obsolete };
}

/** Copy a checked tree into the runtime folder; the manifest goes last, so a crash fails the hash chain loudly. */
export async function promoteTree(
  tree: string,
  runtime: string,
  assembly: Assembly,
): Promise<void> {
  for (const file of Object.keys(assembly.described.files)) {
    await copyFileInto(tree, runtime, file);
  }
  for (const file of assembly.obsolete) await rm(path.join(runtime, file), { force: true });
  await mkdir(runtime, { recursive: true });
  await writeFile(path.join(runtime, MANIFEST_NAME), serialiseManifest(assembly.manifest));
}
