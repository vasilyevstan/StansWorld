import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { NodeIO } from '@gltf-transform/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkRuntimeAssets } from './check';
import { checkGltfShape } from './gltfShape';
import { MANIFEST_NAME, parseManifest, serialiseManifest } from './manifest';
import { sha256Hex } from './maps';
import { createIO } from './optimise';
import {
  type TestPack,
  commitPack,
  makeCheckablePack,
  savePack,
  testRecord,
  tinyChecks,
} from './packTesting';

type Key = string | number;
type Gate = (json: unknown) => Promise<string[]>;

/** Wrong values for whatever is there: none of them is what the format asks for anywhere it is tried. */
const WRONG: [label: string, value: unknown][] = [
  ['null', null],
  ['true', true],
  ['"x"', 'x'],
  ['-1', -1],
  ['1.5', 1.5],
  ['[]', []],
  ['{}', {}],
];
const DELETE = Symbol('delete');

const kindOf = (value: unknown) =>
  value === null ? 'null' : Array.isArray(value) ? 'list' : typeof value;

/** The path of every JSON value below `value`, looking at the first `width` entries of each list. */
function* pathsOf(value: unknown, at: Key[] = [], width = 2): Generator<Key[]> {
  yield at;
  if (Array.isArray(value)) {
    for (let index = 0; index < Math.min(value.length, width + 1); index++) {
      yield* pathsOf(value[index], [...at, index], width);
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, entry] of Object.entries(value)) yield* pathsOf(entry, [...at, key], width);
  }
}

const valueAt = (json: unknown, at: Key[]) =>
  at.reduce<unknown>((value, key) => (value as Record<Key, unknown>)[key], json);

function patched(json: unknown, at: Key[], replacement: unknown): unknown {
  const copy = structuredClone(json);
  const parent = valueAt(copy, at.slice(0, -1)) as Record<Key, unknown>;
  const last = at[at.length - 1];
  if (replacement === DELETE) delete parent[last];
  else parent[last] = structuredClone(replacement);
  return copy;
}

const patternOf = (at: Key[]) => at.map((key) => (typeof key === 'number' ? '*' : key)).join('.');

let root: string;
let pack: TestPack;
let manifestText: string;
let resources: Record<string, Uint8Array<ArrayBuffer>>;
let io: NodeIO;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'sw-sweep-'));
  pack = await makeCheckablePack(root);
  // What a real pack has besides its geometry: a sampler for its textures and an animation.
  Object.assign(pack.json, {
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }],
    animations: [
      {
        samplers: [{ input: 0, output: 0 }],
        channels: [{ sampler: 0, target: { node: 1, path: 'translation' } }],
      },
    ],
  });
  for (const texture of pack.json.textures ?? []) Object.assign(texture, { sampler: 0 });
  // What a pack may carry without the pipeline writing it: cameras, a node that looks through one,
  // and a material extension with a texture reference. Nested values only get tried where they exist.
  Object.assign(pack.json, {
    cameras: [
      { type: 'perspective', perspective: { yfov: 0.8, znear: 0.1, zfar: 100, aspectRatio: 1.5 } },
      { type: 'orthographic', orthographic: { xmag: 2, ymag: 2, znear: 0.1, zfar: 50 } },
    ],
    extensionsUsed: [...(pack.json.extensionsUsed ?? []), 'KHR_materials_clearcoat'],
  });
  Object.assign(pack.json.nodes![1], { camera: 0 });
  Object.assign(pack.json.materials![0].extensions!, {
    KHR_materials_clearcoat: { clearcoatFactor: 0.5, clearcoatTexture: { index: 0 } },
  });
  await savePack(pack);
  await commitPack(pack, testRecord(pack));
  manifestText = await readFile(path.join(root, MANIFEST_NAME), 'utf8');

  resources = {};
  const folder = path.join(root, path.posix.dirname(pack.gltf));
  const uris = [...(pack.json.buffers ?? []), ...(pack.json.images ?? [])].map((item) => item.uri);
  for (const uri of uris) {
    if (uri !== undefined) resources[uri] = new Uint8Array(await readFile(path.join(folder, uri)));
  }
  io = await createIO();
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The loader is the oracle: gltf-transform with the meshopt decoder, given a copy because it rewrites what it reads. */
async function loaderError(json: unknown): Promise<string | null> {
  try {
    await io.readJSON({ json: structuredClone(json) as never, resources });
    return null;
  } catch (error) {
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
}

/**
 * Everything `npm run assets:check` says about the pack once its glTF is this JSON and its manifest
 * describes that file, as a build that hashes its own output would leave it. The shape gate runs
 * first because it is the first thing the checker does; that only saves writing the files.
 */
const wholeChain: Gate = async (json) => {
  const shape = checkGltfShape(json);
  if (shape.length > 0) return shape;
  const text = JSON.stringify(json);
  await writeFile(path.join(root, pack.gltf), text);
  const manifest = parseManifest(manifestText);
  manifest.files[pack.gltf] = {
    bytes: Buffer.byteLength(text),
    sha256: sha256Hex(Buffer.from(text)),
  };
  await writeFile(path.join(root, MANIFEST_NAME), serialiseManifest(manifest));
  const checked = await checkRuntimeAssets(root, async (target) =>
    target === 'tiny' ? tinyChecks : undefined,
  );
  return checked.findings;
};

type Mutation = { id: string; json: unknown };

/** Every value the pack has, replaced by each wrong value of another kind, or deleted. */
function* replacements(): Generator<Mutation> {
  for (const at of pathsOf(pack.json)) {
    if (at.length === 0) continue;
    const current = valueAt(pack.json, at);
    const candidates = WRONG.filter(
      ([, value]) =>
        kindOf(value) !== kindOf(current) || (typeof value === 'number' && value !== current),
    ) as [string, unknown][];
    if (typeof at[at.length - 1] === 'string') candidates.push(['delete', DELETE]);
    for (const [label, replacement] of candidates) {
      yield { id: `${patternOf(at)} <- ${label}`, json: patched(pack.json, at, replacement) };
    }
  }
}

const EXTENSIONS_AND_EXTRAS = ['extensions', 'extras'];
const TEXTURE_INFO = ['index', 'texCoord', 'scale', 'strength', ...EXTENSIONS_AND_EXTRAS];

/**
 * What glTF 2.0 lets an object carry, by the pattern of its path (`*` stands for any list index).
 * A loader reads every one of these, so a wrong value in a property the pack does not use yet
 * is a way in that a sweep of the values that are there cannot see.
 */
const PROPERTIES: [pattern: string, names: string[]][] = [
  [
    '',
    [
      'asset',
      'extensionsUsed',
      'extensionsRequired',
      'accessors',
      'animations',
      'buffers',
      'bufferViews',
      'cameras',
      'images',
      'materials',
      'meshes',
      'nodes',
      'samplers',
      'scene',
      'scenes',
      'skins',
      'textures',
      ...EXTENSIONS_AND_EXTRAS,
    ],
  ],
  ['asset', ['version', 'minVersion', 'generator', 'copyright', ...EXTENSIONS_AND_EXTRAS]],
  [
    'accessors.*',
    [
      'bufferView',
      'byteOffset',
      'componentType',
      'normalized',
      'count',
      'type',
      'max',
      'min',
      'sparse',
      'name',
      ...EXTENSIONS_AND_EXTRAS,
    ],
  ],
  ['animations.*', ['channels', 'samplers', 'name', ...EXTENSIONS_AND_EXTRAS]],
  ['animations.*.channels.*', ['sampler', 'target', ...EXTENSIONS_AND_EXTRAS]],
  ['animations.*.channels.*.target', ['node', 'path', ...EXTENSIONS_AND_EXTRAS]],
  ['animations.*.samplers.*', ['input', 'interpolation', 'output', ...EXTENSIONS_AND_EXTRAS]],
  ['buffers.*', ['uri', 'byteLength', 'name', ...EXTENSIONS_AND_EXTRAS]],
  [
    'bufferViews.*',
    [
      'buffer',
      'byteOffset',
      'byteLength',
      'byteStride',
      'target',
      'name',
      ...EXTENSIONS_AND_EXTRAS,
    ],
  ],
  ['images.*', ['uri', 'mimeType', 'bufferView', 'name', ...EXTENSIONS_AND_EXTRAS]],
  [
    'materials.*',
    [
      'name',
      'pbrMetallicRoughness',
      'normalTexture',
      'occlusionTexture',
      'emissiveTexture',
      'emissiveFactor',
      'alphaMode',
      'alphaCutoff',
      'doubleSided',
      ...EXTENSIONS_AND_EXTRAS,
    ],
  ],
  [
    'materials.*.pbrMetallicRoughness',
    [
      'baseColorFactor',
      'baseColorTexture',
      'metallicFactor',
      'roughnessFactor',
      'metallicRoughnessTexture',
      ...EXTENSIONS_AND_EXTRAS,
    ],
  ],
  ['materials.*.pbrMetallicRoughness.baseColorTexture', TEXTURE_INFO],
  ['materials.*.pbrMetallicRoughness.metallicRoughnessTexture', TEXTURE_INFO],
  ['materials.*.normalTexture', TEXTURE_INFO],
  ['materials.*.occlusionTexture', TEXTURE_INFO],
  ['materials.*.emissiveTexture', TEXTURE_INFO],
  ['meshes.*', ['primitives', 'weights', 'name', ...EXTENSIONS_AND_EXTRAS]],
  [
    'meshes.*.primitives.*',
    ['attributes', 'indices', 'material', 'mode', 'targets', ...EXTENSIONS_AND_EXTRAS],
  ],
  [
    'nodes.*',
    [
      'camera',
      'children',
      'skin',
      'matrix',
      'mesh',
      'rotation',
      'scale',
      'translation',
      'weights',
      'name',
      ...EXTENSIONS_AND_EXTRAS,
    ],
  ],
  ['samplers.*', ['magFilter', 'minFilter', 'wrapS', 'wrapT', 'name', ...EXTENSIONS_AND_EXTRAS]],
  ['scenes.*', ['nodes', 'name', ...EXTENSIONS_AND_EXTRAS]],
  ['skins.*', ['inverseBindMatrices', 'skeleton', 'joints', 'name', ...EXTENSIONS_AND_EXTRAS]],
  ['textures.*', ['sampler', 'source', 'name', ...EXTENSIONS_AND_EXTRAS]],
  [
    'bufferViews.*.extensions.EXT_meshopt_compression',
    ['buffer', 'byteOffset', 'byteLength', 'byteStride', 'count', 'mode', 'filter'],
  ],
  ['buffers.*.extensions.EXT_meshopt_compression', ['fallback']],
  ['textures.*.extensions.KHR_texture_basisu', ['source']],
  ['materials.*.extensions.STANSWORLD_tint_mask', ['tintMaskTexture']],
  ['cameras.*', ['type', 'perspective', 'orthographic', 'name', ...EXTENSIONS_AND_EXTRAS]],
  ['cameras.*.perspective', ['aspectRatio', 'yfov', 'zfar', 'znear', ...EXTENSIONS_AND_EXTRAS]],
  ['cameras.*.orthographic', ['xmag', 'ymag', 'zfar', 'znear', ...EXTENSIONS_AND_EXTRAS]],
  [
    'materials.*.extensions.KHR_materials_clearcoat',
    [
      'clearcoatFactor',
      'clearcoatTexture',
      'clearcoatRoughnessFactor',
      'clearcoatRoughnessTexture',
      'clearcoatNormalTexture',
    ],
  ],
  ['materials.*.extensions.KHR_materials_clearcoat.clearcoatTexture', TEXTURE_INFO],
];

/** Every property from `PROPERTIES` that the pack lacks, added with each wrong value. */
function* additions(): Generator<Mutation> {
  for (const at of pathsOf(pack.json)) {
    const listed = PROPERTIES.find(([pattern]) => pattern === patternOf(at));
    const current = valueAt(pack.json, at);
    if (!listed || typeof current !== 'object' || current === null || Array.isArray(current)) {
      continue;
    }
    for (const name of listed[1]) {
      if (Object.hasOwn(current, name)) continue;
      for (const [label, value] of WRONG) {
        yield {
          id: `${listed[0]}.${name} <- ${label}`,
          json: patched(pack.json, [...at, name], value),
        };
      }
    }
  }
}

/**
 * Mutations, as `path <- value`, that a gate lets through although the loader cannot read the
 * result. The loader runs only after every gate call, and only on files the gate let through: a
 * file the gate refuses can hold meshopt fields that make the decoder trap, and a decoder that has
 * trapped fails every later read, which would make every later gate call refuse its file too.
 */
async function sweep(gate: Gate, mutations: Iterable<Mutation>) {
  const passed: Mutation[] = [];
  let tried = 0;
  for (const mutation of mutations) {
    tried++;
    if ((await gate(mutation.json)).length === 0) passed.push(mutation);
  }
  const holes = new Set<string>();
  for (const { id, json } of passed) {
    if ((await loaderError(json)) !== null) holes.add(id);
  }
  return { tried, letThrough: passed.length, holes: [...holes].sort() };
}

describe('G11 glTF shape: wrong types against the loader', () => {
  it('starts from a pack that the whole chain and the loader both accept (the control)', async () => {
    expect(await wholeChain(pack.json)).toEqual([]);
    expect(await loaderError(pack.json)).toBeNull();
  });

  it.each<[string, Key[], unknown]>([
    [
      'a compressed descriptor that is true',
      ['bufferViews', 0, 'extensions', 'EXT_meshopt_compression'],
      true,
    ],
    ['an animation sampler that is null', ['animations', 0, 'samplers', 0], null],
    ['a texture sampler that is text', ['textures', 0, 'sampler'], 'x'],
    ['a list of samplers that is not a list', ['samplers'], {}],
  ])('the oracle sees what the loader cannot read: %s', async (_name, at, value) => {
    expect(await loaderError(patched(pack.json, at, value))).not.toBeNull();
  });

  it('records a hole when a gate lets through a pack that the loader cannot read (the oracle is live)', async () => {
    const broken = patched(pack.json, ['cameras'], [{}]);
    expect(await sweep(async () => [], [{ id: 'cameras <- [{}]', json: broken }])).toEqual({
      tried: 1,
      letThrough: 1,
      holes: ['cameras <- [{}]'],
    });
    expect(await sweep(wholeChain, [{ id: 'cameras <- [{}]', json: broken }])).toEqual({
      tried: 1,
      letThrough: 0,
      holes: [],
    });
  });

  describe('packs that the loader cannot read, each of which an earlier version of the chain let through', () => {
    const camera = { type: 'perspective', perspective: { yfov: 0.8, znear: 0.1 } };
    const withExtension = (name: string, payload: unknown) =>
      patched(
        patched(pack.json, ['extensionsUsed'], [...(pack.json.extensionsUsed ?? []), name]),
        ['extensions'],
        { [name]: payload },
      );
    // Built when the test runs: the pack they start from exists only after `beforeAll`.
    const cases: [string, () => unknown][] = [
      ['a camera that has no type and no projection', () => patched(pack.json, ['cameras'], [{}])],
      [
        'a perspective camera without its projection, after four valid ones',
        () =>
          patched(
            pack.json,
            ['cameras'],
            [camera, camera, camera, camera, { type: 'perspective', perspective: null }],
          ),
      ],
      [
        'a skin with no joints, appended',
        () => patched(pack.json, ['skins'], [...pack.json.skins!, {}]),
      ],
      [
        'an extension that the file requires and the loader does not know',
        () =>
          patched(
            pack.json,
            ['extensionsRequired'],
            [...(pack.json.extensionsRequired ?? []), 'VENDOR_unknown'],
          ),
      ],
      [
        'a texture reference of 9e100 in a declared material extension',
        () =>
          patched(
            pack.json,
            ['materials', 0, 'extensions', 'KHR_materials_clearcoat', 'clearcoatTexture', 'index'],
            9e100,
          ),
      ],
      [
        'a declared light extension with a null light',
        () => withExtension('KHR_lights_punctual', { lights: [null] }),
      ],
      [
        'a declared variants extension with a null variant',
        () => withExtension('KHR_materials_variants', { variants: [null] }),
      ],
    ];

    it.each(cases)('%s', async (_name, build) => {
      const json = build();
      expect(await loaderError(json), 'the loader cannot read it').not.toBeNull();
      expect(await wholeChain(json), 'the chain refuses it').not.toEqual([]);
    });
  });

  it('lets nothing through: no wrong value the loader cannot read passes the whole chain', async () => {
    const { tried, letThrough, holes } = await sweep(wholeChain, replacements());
    // A sweep that tried little, or whose chain refused everything, would pass without proving anything.
    expect(tried, 'mutations tried').toBeGreaterThan(800);
    expect(letThrough, 'mutations the chain let through to the loader').toBeGreaterThan(30);
    expect(holes).toEqual([]);
  }, 120_000);

  it('lets nothing through: no property the pack lacks can be added with a wrong value', async () => {
    const { tried, letThrough, holes } = await sweep(wholeChain, additions());
    expect(tried, 'mutations tried').toBeGreaterThan(800);
    expect(letThrough, 'mutations the chain let through to the loader').toBeGreaterThan(400);
    expect(holes).toEqual([]);
  }, 120_000);
});
