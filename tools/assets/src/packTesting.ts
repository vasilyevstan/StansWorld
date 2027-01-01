import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import {
  KHR_DF_MODEL_ETC1S,
  KHR_DF_MODEL_UASTC,
  KHR_DF_TRANSFER_LINEAR,
  KHR_DF_TRANSFER_SRGB,
  KHR_SUPERCOMPRESSION_BASISLZ,
  KHR_SUPERCOMPRESSION_NONE,
  KHR_SUPERCOMPRESSION_ZSTD,
  type Supercompression,
  VK_FORMAT_UNDEFINED,
  type VKFormat,
  createDefaultContainer,
  write,
} from 'ktx-parse';
import { MeshoptEncoder } from 'meshoptimizer';
import type { PackChecks } from './check';
import { diskReader, listFiles } from './files';
import { checkRuntimePack } from './format';
import type { RigContract } from './gates/rig';
import type { GltfJson } from './gltfJson';
import {
  type BuildRecord,
  MANIFEST_NAME,
  type Manifest,
  describePack,
  emptyManifest,
  mergePack,
  serialiseManifest,
} from './manifest';
import { sha256Hex } from './maps';
import type { MapSlot } from './materials';

export interface KtxOptions {
  width?: number;
  height?: number;
  model?: 'etc1s' | 'uastc';
  transfer?: 'srgb' | 'linear';
  /** Stored mip levels; defaults to the complete chain. */
  levels?: number;
  /** The level count the header states; 0 asks the loader to generate the chain. */
  headerLevels?: number;
  vkFormat?: VKFormat;
  /** Header and descriptor values that the gates judge, for files that break the contract. */
  supercompression?: Supercompression;
  colorModel?: number;
  transferFunction?: number;
  faces?: number;
  layers?: number;
  depth?: number;
  /** Changes the bytes without changing the structure, so two textures do not collide. */
  salt?: number;
  /** Mip levels whose stored data is empty. */
  emptyLevels?: number[];
  /** The byte length a level decompresses to, for files whose levels are not the size their mip needs. */
  sizes?: Record<number, number>;
  /** What the header declares as the uncompressed length of a level; the real length by default. */
  declared?: Record<number, number>;
  /** Mip levels whose first stored byte is zeroed: a damaged Zstandard frame. */
  damaged?: number[];
}

/** The bytes a UASTC mip level needs: one 16-byte block per 4 x 4 texels, edges rounded up. */
export function uastcLevelBytes(width: number, height: number, level: number): number {
  const blocks = (side: number) => Math.ceil(Math.max(1, side >> level) / 4);
  return blocks(width) * blocks(height) * 16;
}

/**
 * A structurally valid KTX2 file without pixel data a GPU could use: the gates read headers, the
 * size of every level and, for Zstandard, the frames. UASTC levels have the size their mip needs
 * and Zstandard levels are real frames, so a damaged level differs from a good one.
 */
export function syntheticKtx2(options: KtxOptions = {}): Uint8Array {
  const { width = 16, height = 16, model = 'etc1s', transfer = 'srgb', salt = 0 } = options;
  const full = Math.floor(Math.log2(Math.max(width, height))) + 1;
  const levels = options.levels ?? full;
  const scheme =
    options.supercompression ??
    (model === 'etc1s' ? KHR_SUPERCOMPRESSION_BASISLZ : KHR_SUPERCOMPRESSION_NONE);
  const container = createDefaultContainer();
  container.vkFormat = options.vkFormat ?? VK_FORMAT_UNDEFINED;
  container.typeSize = 1;
  container.pixelWidth = width;
  container.pixelHeight = height;
  container.pixelDepth = options.depth ?? 0;
  container.layerCount = options.layers ?? 0;
  container.faceCount = options.faces ?? 1;
  container.levelCount = options.headerLevels ?? levels;
  container.levels = Array.from({ length: levels }, (_, level) => {
    const size =
      options.sizes?.[level] ?? (model === 'uastc' ? uastcLevelBytes(width, height, level) : 16);
    const raw = new Uint8Array(size).fill(salt + level);
    const stored = new Uint8Array(
      scheme === KHR_SUPERCOMPRESSION_ZSTD ? zstdCompressSync(raw) : raw,
    );
    if (options.damaged?.includes(level)) stored[0] = 0;
    return {
      levelData: options.emptyLevels?.includes(level) ? new Uint8Array(0) : stored,
      uncompressedByteLength:
        options.declared?.[level] ??
        (model === 'uastc' || scheme === KHR_SUPERCOMPRESSION_ZSTD ? raw.length : 0),
    };
  });
  const descriptor = container.dataFormatDescriptor[0];
  descriptor.colorModel =
    options.colorModel ?? (model === 'etc1s' ? KHR_DF_MODEL_ETC1S : KHR_DF_MODEL_UASTC);
  descriptor.transferFunction =
    options.transferFunction ??
    (transfer === 'srgb' ? KHR_DF_TRANSFER_SRGB : KHR_DF_TRANSFER_LINEAR);
  container.supercompressionScheme = scheme;
  if (model === 'etc1s') {
    container.globalData = {
      endpointCount: 1,
      selectorCount: 1,
      imageDescs: Array.from({ length: levels }, () => ({
        imageFlags: 0,
        rgbSliceByteOffset: 0,
        rgbSliceByteLength: 16,
        alphaSliceByteOffset: 0,
        alphaSliceByteLength: 0,
      })),
      endpointsData: new Uint8Array(1),
      selectorsData: new Uint8Array(1),
      tablesData: new Uint8Array(1),
      extendedData: new Uint8Array(0),
    };
  }
  return write(container);
}

export const SLOT_KTX: Record<MapSlot, KtxOptions> = {
  baseColor: { model: 'etc1s', transfer: 'srgb', salt: 10 },
  normal: { model: 'uastc', transfer: 'linear', salt: 20 },
  orm: { model: 'etc1s', transfer: 'linear', salt: 30 },
  tintMask: { model: 'etc1s', transfer: 'linear', salt: 40 },
};

export const SLOT_ORDER: MapSlot[] = ['baseColor', 'normal', 'orm', 'tintMask'];

/** The path of a texture file under its content-hashed name. */
export function textureName(bytes: Uint8Array): string {
  return `tex/${sha256Hex(bytes).slice(0, 16)}.ktx2`;
}

export interface TestPack {
  root: string;
  /** Root-relative path of the .gltf. */
  gltf: string;
  json: GltfJson;
  /** Root-relative texture path per slot. */
  textures: Record<MapSlot, string>;
}

type Semantic = 'POSITION' | 'JOINTS_0' | 'WEIGHTS_0';

/** What one vertex of an attribute takes: the accessor it needs and its bytes (weights as a pipeline writes them: normalised bytes). */
const ATTRIBUTES: Record<
  Semantic,
  { type: string; componentType: number; stride: number; normalized?: true }
> = {
  POSITION: { type: 'VEC3', componentType: 5126, stride: 12 },
  JOINTS_0: { type: 'VEC4', componentType: 5121, stride: 4 },
  WEIGHTS_0: { type: 'VEC4', componentType: 5121, stride: 4, normalized: true },
};
const STARTING_VERTICES = 3;
/** The .bin of a pack is never smaller than this; tests that damage or resize it rely on the number. */
const MIN_BIN_BYTES = 64;

const binName = (gltf: string) => `${path.posix.basename(gltf, '.gltf')}.bin`;

/**
 * Give the first primitive `count` vertices of every attribute it names: one accessor and one
 * compressed view each, over real meshopt data that a decoder reads back. The pack has no fallback
 * buffer, so the .bin is padded to the size the uncompressed views would have.
 */
async function writeGeometry(pack: TestPack, count: number): Promise<void> {
  await MeshoptEncoder.ready;
  const primitive = pack.json.meshes![0].primitives[0];
  const semantics = Object.keys(primitive.attributes) as Semantic[];
  const views: NonNullable<GltfJson['bufferViews']> = [];
  const accessors: NonNullable<GltfJson['accessors']> = [];
  const encoded: { offset: number; data: Uint8Array }[] = [];
  let offset = 0;
  let uncompressed = 0;
  semantics.forEach((semantic, index) => {
    const { type, componentType, stride, normalized } = ATTRIBUTES[semantic];
    const data = MeshoptEncoder.encodeVertexBuffer(new Uint8Array(count * stride), count, stride);
    encoded.push({ offset, data });
    views.push({
      buffer: 0,
      byteOffset: 0,
      byteLength: count * stride,
      byteStride: stride,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: offset,
          byteLength: data.length,
          byteStride: stride,
          count,
          mode: 'ATTRIBUTES',
          filter: 'NONE',
        },
      },
    });
    accessors.push({
      bufferView: index,
      componentType,
      type,
      count,
      ...(normalized && { normalized }),
    });
    primitive.attributes[semantic] = index;
    offset += Math.ceil(data.length / 4) * 4;
    uncompressed = Math.max(uncompressed, count * stride);
  });
  const bin = new Uint8Array(Math.max(offset, uncompressed, MIN_BIN_BYTES));
  for (const { offset: at, data } of encoded) bin.set(data, at);
  await writeFile(path.join(pack.root, path.posix.dirname(pack.gltf), binName(pack.gltf)), bin);
  pack.json.buffers![0].byteLength = bin.length;
  pack.json.bufferViews = views;
  pack.json.accessors = accessors;
}

/** Write a valid pack (four textures, one material using all of them) under `root`. */
export async function makePack(
  root: string,
  overrides: Partial<Record<MapSlot, KtxOptions>> = {},
  gltf = 'characters/test.gltf',
): Promise<TestPack> {
  const textures = {} as Record<MapSlot, string>;
  for (const slot of SLOT_ORDER) {
    const bytes = syntheticKtx2({ ...SLOT_KTX[slot], ...overrides[slot] });
    textures[slot] = textureName(bytes);
    await mkdir(path.join(root, 'tex'), { recursive: true });
    await writeFile(path.join(root, textures[slot]), bytes);
  }
  const folder = path.posix.dirname(gltf);
  const up = path.posix.relative(folder, 'tex');
  await mkdir(path.join(root, folder), { recursive: true });
  const json: GltfJson = {
    asset: { version: '2.0' },
    extensionsUsed: ['EXT_meshopt_compression', 'KHR_texture_basisu', 'STANSWORLD_tint_mask'],
    extensionsRequired: ['EXT_meshopt_compression', 'KHR_texture_basisu'],
    buffers: [{ uri: binName(gltf), byteLength: 0 }],
    bufferViews: [],
    accessors: [],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    images: SLOT_ORDER.map((slot) => ({
      uri: `${up}/${path.posix.basename(textures[slot])}`,
      mimeType: 'image/ktx2',
    })),
    textures: SLOT_ORDER.map((_, index) => ({
      extensions: { KHR_texture_basisu: { source: index } },
    })),
    materials: [
      {
        name: 'mat_body',
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
          metallicRoughnessTexture: { index: 2 },
        },
        normalTexture: { index: 1 },
        occlusionTexture: { index: 2 },
        extensions: { STANSWORLD_tint_mask: { tintMaskTexture: { index: 3 } } },
      },
    ],
  };
  const pack: TestPack = { root, gltf, json, textures };
  await writeGeometry(pack, STARTING_VERTICES);
  await savePack(pack);
  return pack;
}

/** Write `pack.json` back to disk after a test changed it. */
export async function savePack(pack: TestPack): Promise<void> {
  await writeFile(path.join(pack.root, pack.gltf), JSON.stringify(pack.json));
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** A one-joint rig, the smallest contract a pack can satisfy. */
export const tinyRig: RigContract = {
  version: 1,
  joints: [{ name: 'j00_root', parent: null, ibm: IDENTITY }],
  lods: {},
};

/** The checks {@link makeCheckablePack} satisfies: one part `body`, one band, 50 px/m on `mat_body`. */
export const tinyChecks: PackChecks = {
  parts: { required: ['body'], bands: ['lod0'] },
  composition: ['body'],
  bands: ['lod0'],
  rig: tinyRig,
  density: [{ material: /^mat_body$/, min: { lod0: 50 } }],
};

/** Give the pack `count` vertices: every accessor, its compressed view and the .bin are written again to hold them. */
export async function setVertexCount(pack: TestPack, count: number): Promise<void> {
  await writeGeometry(pack, count);
}

/**
 * Append a compressed view with real data: `count` elements of `stride` bytes in `mode`, whose
 * compressed bytes are added to the .bin. The view reads the stored buffer unless `over` names
 * another (a fallback). Returns the index of the view.
 */
export async function addCompressedView(
  pack: TestPack,
  options: {
    count?: number;
    stride?: number;
    mode?: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
    over?: number;
  } = {},
): Promise<number> {
  const { count = 4, stride = 16, mode = 'ATTRIBUTES', over = 0 } = options;
  await MeshoptEncoder.ready;
  const source = new Uint8Array(count * stride);
  if (mode !== 'ATTRIBUTES') {
    const indices = stride === 2 ? new Uint16Array(count) : new Uint32Array(count);
    indices.forEach((_, index) => {
      indices[index] = index % 3;
    });
    source.set(new Uint8Array(indices.buffer));
  }
  const data = MeshoptEncoder.encodeGltfBuffer(source, count, stride, mode);
  const file = path.join(pack.root, path.posix.dirname(pack.gltf), binName(pack.gltf));
  const stored = new Uint8Array(await readFile(file));
  const offset = Math.ceil(stored.length / 4) * 4;
  const bin = new Uint8Array(Math.max(offset + data.length, count * stride));
  bin.set(stored);
  bin.set(data, offset);
  await writeFile(file, bin);
  pack.json.buffers![0].byteLength = bin.length;
  const views = pack.json.bufferViews!;
  views.push({
    buffer: over,
    byteOffset: 0,
    byteLength: count * stride,
    ...(mode === 'ATTRIBUTES' && { byteStride: stride }),
    extensions: {
      EXT_meshopt_compression: {
        buffer: 0,
        byteOffset: offset,
        byteLength: data.length,
        byteStride: stride,
        count,
        mode,
        filter: 'NONE',
      },
    },
  });
  return views.length - 1;
}

/** A `makePack` pack whose glTF also has the nodes, skin and 100 triangles that {@link tinyChecks} wants. */
export async function makeCheckablePack(
  root: string,
  gltf?: string,
  overrides: Partial<Record<MapSlot, KtxOptions>> = {},
): Promise<TestPack> {
  const pack = await makePack(root, overrides, gltf);
  Object.assign(pack.json, {
    scenes: [{ nodes: [0, 2] }],
    nodes: [
      { name: 'Armature', children: [1] },
      { name: 'j00_root' },
      { name: 'Parts', children: [3] },
      { name: 'body', children: [4] },
      { name: 'body_lod0', mesh: 0, skin: 0 },
    ],
    skins: [{ joints: [1] }],
    meshes: [
      {
        primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 }, material: 0 }],
      },
    ],
  });
  await setVertexCount(pack, 300);
  await savePack(pack);
  return pack;
}

/** What a build would record about a {@link makeCheckablePack} pack; every texture has its own source image. */
export function testRecord(pack: TestPack, target = 'tiny'): BuildRecord {
  return {
    target,
    textures: Object.fromEntries(
      SLOT_ORDER.map((slot) => [
        pack.textures[slot],
        {
          slot,
          sourceSha256: sha256Hex(new TextEncoder().encode(`${pack.gltf}:${slot}`)),
          std: [40, 40, 40] as [number, number, number],
          coverage: [1, 1, 1] as [number, number, number],
        },
      ]),
    ),
    density: [
      { node: 'body_lod0', band: 'lod0', material: 'mat_body', pxPerMetre: 60, triangles: 100 },
    ],
  };
}

/** Describe a pack with its build record and write `manifest.json` beside it, as a build does. */
export async function commitPack(
  pack: TestPack,
  record: BuildRecord,
  base: Manifest = emptyManifest(),
): Promise<Manifest> {
  const checked = await checkRuntimePack(pack.gltf, diskReader(pack.root));
  const { manifest } = mergePack(base, await describePack(pack.root, pack.gltf, checked, record));
  await writeFile(path.join(pack.root, MANIFEST_NAME), serialiseManifest(manifest));
  return manifest;
}

/** Every file of a tree with its hash, so a test can say exactly what an operation changed. */
export async function snapshot(tree: string): Promise<Record<string, string>> {
  const { files } = await listFiles(tree);
  return Object.fromEntries(
    await Promise.all(
      files.map(async (file) => [file, sha256Hex(await readFile(path.join(tree, file)))]),
    ),
  );
}
