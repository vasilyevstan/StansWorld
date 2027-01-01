import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  KHR_DF_MODEL_ETC1S,
  KHR_DF_MODEL_UASTC,
  KHR_DF_TRANSFER_LINEAR,
  KHR_DF_TRANSFER_SRGB,
  KHR_SUPERCOMPRESSION_BASISLZ,
  KHR_SUPERCOMPRESSION_NONE,
  type Supercompression,
  VK_FORMAT_UNDEFINED,
  type VKFormat,
  createDefaultContainer,
  write,
} from 'ktx-parse';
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
}

/** A structurally valid KTX2 file without real pixel data: the gates read headers, not pixels. */
export function syntheticKtx2(options: KtxOptions = {}): Uint8Array {
  const { width = 16, height = 16, model = 'etc1s', transfer = 'srgb', salt = 0 } = options;
  const full = Math.floor(Math.log2(Math.max(width, height))) + 1;
  const levels = options.levels ?? full;
  const container = createDefaultContainer();
  container.vkFormat = options.vkFormat ?? VK_FORMAT_UNDEFINED;
  container.typeSize = 1;
  container.pixelWidth = width;
  container.pixelHeight = height;
  container.pixelDepth = options.depth ?? 0;
  container.layerCount = options.layers ?? 0;
  container.faceCount = options.faces ?? 1;
  container.levelCount = options.headerLevels ?? levels;
  container.levels = Array.from({ length: levels }, (_, level) => ({
    levelData: options.emptyLevels?.includes(level)
      ? new Uint8Array(0)
      : new Uint8Array(16).fill(salt + level),
    uncompressedByteLength: model === 'uastc' ? 16 : 0,
  }));
  const descriptor = container.dataFormatDescriptor[0];
  descriptor.colorModel =
    options.colorModel ?? (model === 'etc1s' ? KHR_DF_MODEL_ETC1S : KHR_DF_MODEL_UASTC);
  descriptor.transferFunction =
    options.transferFunction ??
    (transfer === 'srgb' ? KHR_DF_TRANSFER_SRGB : KHR_DF_TRANSFER_LINEAR);
  if (model === 'etc1s') {
    container.supercompressionScheme = options.supercompression ?? KHR_SUPERCOMPRESSION_BASISLZ;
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
  } else {
    container.supercompressionScheme = options.supercompression ?? KHR_SUPERCOMPRESSION_NONE;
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

/** Vertices of the one accessor every pack has, and the .bin that holds them (3 x float). */
const VERTEX_BYTES = 12;
const STARTING_VERTICES = 3;

const binName = (gltf: string) => `${path.posix.basename(gltf, '.gltf')}.bin`;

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
  const bin = binName(gltf);
  const binBytes = 64;
  await mkdir(path.join(root, folder), { recursive: true });
  await writeFile(path.join(root, folder, bin), new Uint8Array(binBytes));
  const json: GltfJson = {
    asset: { version: '2.0' },
    extensionsUsed: ['EXT_meshopt_compression', 'KHR_texture_basisu', 'STANSWORLD_tint_mask'],
    extensionsRequired: ['EXT_meshopt_compression', 'KHR_texture_basisu'],
    buffers: [{ uri: bin, byteLength: binBytes }],
    bufferViews: [
      {
        buffer: 0,
        byteOffset: 0,
        byteLength: binBytes,
        extensions: {
          EXT_meshopt_compression: { buffer: 0, byteOffset: 0, byteLength: binBytes },
        },
      },
    ],
    accessors: [{ bufferView: 0, componentType: 5126, type: 'VEC3', count: STARTING_VERTICES }],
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

/** Give the pack `count` vertices: the accessor, the view over it and the .bin all grow to hold them. */
export async function setVertexCount(pack: TestPack, count: number): Promise<void> {
  const bytes = count * VERTEX_BYTES;
  const bin = path.join(pack.root, path.posix.dirname(pack.gltf), binName(pack.gltf));
  await writeFile(bin, new Uint8Array(bytes));
  pack.json.accessors![0].count = count;
  pack.json.buffers![0].byteLength = bytes;
  const view = pack.json.bufferViews![0];
  view.byteLength = bytes;
  view.extensions = { EXT_meshopt_compression: { buffer: 0, byteOffset: 0, byteLength: bytes } };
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
        primitives: [{ attributes: { POSITION: 0, JOINTS_0: 0, WEIGHTS_0: 0 }, material: 0 }],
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
