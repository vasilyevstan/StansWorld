import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type Document,
  type JSONDocument,
  NodeIO,
  PropertyType,
  type Texture,
} from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRTextureBasisu } from '@gltf-transform/extensions';
import { meshopt, prune } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { type PackChecks, checkPackStructure } from './check';
import {
  type DensityMeasurement,
  type TextureSize,
  checkDensityCoverage,
  judgeDensity,
  measureDensity,
} from './density';
import { readInside } from './files';
import { checkRigData } from './gates/rig';
import { type GltfJson, findNodes, nodesOf, triangleCount } from './gltfJson';
import type { BuildRecord } from './manifest';
import {
  type MapStats,
  type RgbaImage,
  checkMapStats,
  decodePng,
  imageSha256,
  mapStats,
  sha256Hex,
} from './maps';
import {
  MAP_SLOTS,
  type MapSlot,
  checkMaterialSlots,
  parseMaterials,
  resolveInside,
  specOf,
} from './materials';
import { remapSkins } from './skins';
import { StansworldTintMask } from './tintMask';

export async function createIO(): Promise<NodeIO> {
  await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready]);
  return new NodeIO()
    .registerExtensions([...ALL_EXTENSIONS, StansworldTintMask])
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
}

export interface OptimiseOptions {
  /** Folder Blender wrote into: `<stem>.glb`, `<stem>.materials.json` and the PNG maps. */
  stageDir: string;
  stem: string;
  /** Runtime folder to write into (a fresh run folder, promoted only after every gate passed). */
  outDir: string;
  /** The pack's path without extension below `outDir`, for example `characters/fixture`. */
  pack: string;
  target: string;
  checks: PackChecks;
  /** Bits for texture coordinates; characters use 14 so a 2K atlas keeps its detail. */
  quantiseTexcoord?: number;
  /** Turns a decoded map into a KTX2 file; injected so tests need no `ktx` binary. */
  encode: (image: RgbaImage, slot: MapSlot) => Promise<Uint8Array>;
}

export interface OptimiseResult {
  findings: string[];
  /** The written .gltf, relative to `outDir`. */
  gltf: string;
  record: BuildRecord;
}

interface LoadedMap {
  slot: MapSlot;
  file: string;
  image: RgbaImage;
  stats: MapStats;
}

const byName = (a: DensityMeasurement, b: DensityMeasurement) =>
  a.node === b.node ? a.material.localeCompare(b.material) : a.node.localeCompare(b.node);

export function vertexTotal(doc: Document): number {
  let total = 0;
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      total += primitive.getAttribute('POSITION')?.getCount() ?? 0;
    }
  }
  return total;
}

/** Triangles per named node must not change when meshopt reorders and quantises the meshes. */
export function compareTriangles(before: GltfJson, after: GltfJson): string[] {
  const findings: string[] = [];
  for (const node of nodesOf(before)) {
    if (node.mesh === undefined || !node.name) continue;
    const [index] = findNodes(after, node.name);
    const mesh = index === undefined ? undefined : nodesOf(after)[index].mesh;
    const was = triangleCount(before, node.mesh);
    const now = mesh === undefined ? 0 : triangleCount(after, mesh);
    if (was !== now)
      findings.push(`"${node.name}": ${was} triangles before compression, ${now} after`);
  }
  return findings;
}

/**
 * Read a compressed pack back. It must decode, with the vertices it had before compression and
 * the same triangles in every named node.
 */
export async function verifyCompression(
  io: NodeIO,
  written: JSONDocument,
  before: GltfJson,
  verticesBefore: number,
): Promise<string[]> {
  // `readJSON` rewrites the object it is given, so it gets a copy; `written.json` is what is written.
  const reread = await io.readJSON({
    json: structuredClone(written.json),
    resources: written.resources,
  });
  const findings: string[] = [];
  const vertices = vertexTotal(reread);
  if (vertices !== verticesBefore) {
    findings.push(
      `the compressed pack decodes to ${vertices} vertices, expected ${verticesBefore}`,
    );
  }
  findings.push(...compareTriangles(before, written.json as unknown as GltfJson));
  return findings;
}

/**
 * Turn a Blender export into a runtime pack: bind the baked maps, run the gates that need the
 * decoded data (G5 data, G8, G9), rebuild one skin per LOD band, encode KTX2, apply meshopt and
 * write `.gltf`, `.bin` and content-hashed textures. Nothing is written when a gate fails.
 */
export async function optimise(options: OptimiseOptions): Promise<OptimiseResult> {
  const { stageDir, stem, outDir, pack, checks } = options;
  const gltfPath = `${pack}.gltf`;
  const io = await createIO();
  const doc = await io.readBinary(await readInside(stageDir, `${stem}.glb`));
  const materials = parseMaterials(
    JSON.parse(new TextDecoder().decode(await readInside(stageDir, `${stem}.materials.json`))),
  );
  const findings: string[] = [...checkMaterialSlots(materials)];

  const modelMaterials = doc.getRoot().listMaterials();
  const modelNames = new Set(modelMaterials.map((material) => material.getName()));
  for (const name of modelNames) {
    if (!specOf(materials, name))
      findings.push(`material "${name}" has no entry in ${stem}.materials.json`);
  }
  for (const name of Object.keys(materials.materials)) {
    if (!modelNames.has(name))
      findings.push(`${stem}.materials.json lists "${name}", which the model does not have`);
  }

  const maps = new Map<string, LoadedMap>();
  const sizes = new Map<string, TextureSize>();
  for (const [name, spec] of Object.entries(materials.materials)) {
    for (const slot of MAP_SLOTS) {
      const file = spec[slot];
      if (!file) continue;
      const key = `${slot}:${file}`;
      let loaded = maps.get(key);
      if (!loaded) {
        try {
          const image = decodePng(await readInside(stageDir, file));
          loaded = { slot, file, image, stats: mapStats(image) };
        } catch (error) {
          findings.push(
            `material "${name}": the ${slot} map "${file}" cannot be read (${(error as Error).message})`,
          );
          continue;
        }
        maps.set(key, loaded);
      }
      findings.push(...checkMapStats(`material "${name}"`, slot, loaded.stats));
      if (slot === 'baseColor')
        sizes.set(name, { width: loaded.image.width, height: loaded.image.height });
    }
  }

  findings.push(...checkRigData(doc, checks.rig), ...remapSkins(doc, checks.rig));
  const density = measureDensity(doc, sizes).sort(byName);
  findings.push(...judgeDensity(density, checks.density));
  const before = (await io.writeJSON(doc)).json as unknown as GltfJson;
  findings.push(...checkPackStructure(before, checks));
  // A measurement that could not be made because of a failure above would only repeat that failure.
  if (findings.length === 0) findings.push(...checkDensityCoverage(density, checks.density));
  const verticesBefore = vertexTotal(doc);
  const record: BuildRecord = { target: options.target, textures: {}, density };
  if (findings.length > 0) return { findings, gltf: gltfPath, record };

  // Encode every map once and bind it; the file name is the hash of the encoded bytes.
  doc.createExtension(KHRTextureBasisu).setRequired(true);
  const tintExtension = doc.createExtension(StansworldTintMask);
  const textures = new Map<string, Texture>();
  for (const [key, loaded] of maps) {
    const bytes = await options.encode(loaded.image, loaded.slot);
    const file = `tex/${sha256Hex(bytes).slice(0, 16)}.ktx2`;
    textures.set(
      key,
      doc
        .createTexture(`${loaded.slot}_${path.basename(loaded.file, '.png')}`)
        .setImage(bytes)
        .setMimeType('image/ktx2')
        .setURI(path.posix.relative(path.posix.dirname(gltfPath), file)),
    );
    record.textures[file] = {
      slot: loaded.slot,
      sourceSha256: imageSha256(loaded.image),
      std: loaded.stats.std,
      coverage: loaded.stats.coverage,
    };
  }
  for (const material of modelMaterials) {
    const spec = specOf(materials, material.getName());
    // Unreachable: a model material without an entry is a finding, and findings return above.
    if (!spec)
      throw new Error(`material "${material.getName()}" has no entry in ${stem}.materials.json`);
    const texture = (slot: MapSlot) => textures.get(`${slot}:${spec[slot]}`) ?? null;
    // The baked maps already include the factors of the export. A normal scale or an occlusion
    // strength would sit on a texture reference, which an export without textures does not have.
    material
      .setBaseColorFactor([1, 1, 1, 1])
      .setMetallicFactor(1)
      .setRoughnessFactor(1)
      .setBaseColorTexture(texture('baseColor'))
      .setNormalTexture(texture('normal'))
      .setOcclusionTexture(texture('orm'))
      .setMetallicRoughnessTexture(texture('orm'));
    if (spec.tinted) {
      material.setExtension(
        'STANSWORLD_tint_mask',
        tintExtension.createTintMask().setTintMaskTexture(texture('tintMask')),
      );
    }
  }
  doc
    .getRoot()
    .listBuffers()
    .forEach((buffer, i) => {
      buffer.setURI(i === 0 ? `${stem}.bin` : `${stem}.${i}.bin`);
    });

  await doc.transform(
    meshopt({
      encoder: MeshoptEncoder,
      level: 'high',
      quantizationVolume: 'scene',
      quantizeTexcoord: options.quantiseTexcoord ?? 14,
    }),
    // Quantising clones each skin per mesh and merges the copies afterwards, which leaves their
    // bind-matrix accessors behind. Attributes that no material uses stay: the gates decide what a
    // pack may carry.
    prune({ propertyTypes: [PropertyType.ACCESSOR], keepAttributes: true }),
  );
  const written = await io.writeJSON(doc);
  findings.push(...(await verifyCompression(io, written, before, verticesBefore)));
  if (findings.length > 0) return { findings, gltf: gltfPath, record };

  const after = written.json as unknown as GltfJson;
  // Every destination is resolved before anything is created, so a path that leaves `outDir` writes nothing.
  const folder = path.posix.dirname(gltfPath);
  const files = [
    { file: resolveInside(outDir, gltfPath), data: JSON.stringify(after) },
    ...Object.entries(written.resources).map(([uri, data]) => ({
      file: resolveInside(outDir, path.posix.join(folder, uri)),
      data,
    })),
  ];
  for (const { file, data } of files) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
  }
  return { findings, gltf: gltfPath, record };
}
