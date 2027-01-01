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

/**
 * Wrong values, as `path <- value`, that a gate lets through although the loader cannot read the
 * result. The loader runs only after every gate call, and only on files the gate let through: a
 * file the gate refuses can hold meshopt fields that make the decoder trap, and a decoder that has
 * trapped fails every later read, which would make every later gate call refuse its file too.
 */
async function sweep(gate: Gate) {
  const passed: [string, unknown][] = [];
  let tried = 0;
  for (const at of pathsOf(pack.json)) {
    if (at.length === 0) continue;
    const current = valueAt(pack.json, at);
    const candidates = WRONG.filter(
      ([, value]) =>
        kindOf(value) !== kindOf(current) || (typeof value === 'number' && value !== current),
    ) as [string, unknown][];
    if (typeof at[at.length - 1] === 'string') candidates.push(['delete', DELETE]);
    for (const [label, replacement] of candidates) {
      tried++;
      const json = patched(pack.json, at, replacement);
      if ((await gate(json)).length === 0) passed.push([`${patternOf(at)} <- ${label}`, json]);
    }
  }
  const holes = new Set<string>();
  for (const [id, json] of passed) {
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

  it('lets nothing through: no wrong value the loader cannot read passes the whole chain', async () => {
    const { tried, letThrough, holes } = await sweep(wholeChain);
    // A sweep that tried little, or whose chain refused everything, would pass without proving anything.
    expect(tried).toBeGreaterThan(1000);
    expect(letThrough).toBeGreaterThan(100);
    expect(holes).toEqual([]);
  }, 120_000);
});
