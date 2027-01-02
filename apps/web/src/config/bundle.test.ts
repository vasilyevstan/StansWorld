import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import { BUDGET_LIMITS, checkBudget, type BuiltFile } from '../render/character-runtime/budget';

const root = fileURLToPath(new URL('../..', import.meta.url));
// Values no real code contains (Three.js holds the short ones), so finding one in a bundle can only
// be the test override.
const OVERRIDE =
  '{"activityMs":4317031,"pingMs":4319033,"hiddenSleepMs":4321037,"graceMs":4323041}';
const MARKERS = [
  'VITE_STANSWORLD_TEST_TIMERS',
  '__stansworld',
  '4317031',
  '4319033',
  '4321037',
  '4323041',
  // The scene's test hooks: the camera override and the pixel read-back.
  'setCameraYaw',
  'pixelAt',
  'drawnBodies',
  'screenPointOf',
  // The character runtime's test hooks (every name the page can call or read).
  'spawnCharacter',
  'setCharacterBand',
  'playCharacter',
  'seekCharacter',
  'advanceCharacter',
  'jointRotation',
  'freezeCharacter',
  'jointWorld',
  'disposeCharacter',
  'disposeAllCharacters',
  'characterLedger',
  'addLedgerBytes',
  'captureRegion',
  'diffRegion',
  'bindSphereOf',
  'renderBand',
  'sphereInFrustum',
];

interface BuiltChunk {
  isEntry: boolean;
  code: string;
  fileName: string;
}

interface BuiltAsset {
  fileName: string;
  bytes: Uint8Array;
}

interface Built {
  chunks: BuiltChunk[];
  assets: BuiltAsset[];
}

// `nodeEnv` is what the shell had when `vite build` ran: unset, or one a developer or a CI job
// exported (Vite takes DEV from it, whatever the mode says).
async function bundle(
  mode: 'production' | 'development',
  nodeEnv: string | undefined,
): Promise<string> {
  return (await chunks(mode, nodeEnv)).map((chunk) => chunk.code).join('\n');
}

async function chunks(
  mode: 'production' | 'development',
  nodeEnv: string | undefined,
): Promise<BuiltChunk[]> {
  return (await built(mode, nodeEnv)).chunks;
}

async function built(
  mode: 'production' | 'development',
  nodeEnv: string | undefined,
): Promise<Built> {
  const saved = { node: process.env.NODE_ENV, timers: process.env.VITE_STANSWORLD_TEST_TIMERS };
  if (nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = nodeEnv;
  process.env.VITE_STANSWORLD_TEST_TIMERS = OVERRIDE;
  try {
    const out = await build({
      root,
      mode,
      logLevel: 'silent',
      configFile: fileURLToPath(new URL('../../vite.config.ts', import.meta.url)),
      build: { write: false, minify: mode === 'production' },
    });
    const outputs = (Array.isArray(out) ? out : [out]) as {
      output: {
        type: string;
        fileName: string;
        code?: string;
        source?: string | Uint8Array;
        isEntry?: boolean;
      }[];
    }[];
    const items = outputs.flatMap((o) => o.output);
    return {
      chunks: items
        .filter((item) => item.type === 'chunk')
        .map((item) => ({
          isEntry: item.isEntry === true,
          code: item.code ?? '',
          fileName: item.fileName,
        })),
      assets: items
        .filter((item) => item.type === 'asset')
        .map((item) => ({
          fileName: item.fileName,
          bytes:
            typeof item.source === 'string'
              ? new TextEncoder().encode(item.source)
              : (item.source ?? new Uint8Array()),
        })),
    };
  } finally {
    for (const [key, value] of [
      ['NODE_ENV', saved.node],
      ['VITE_STANSWORLD_TEST_TIMERS', saved.timers],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('the test hooks never reach a production bundle', () => {
  // An inherited NODE_ENV makes Vite report DEV true even for `--mode production`; the guards also
  // ask for a non-production mode, so the hooks stay out of every one of these builds.
  it.each([
    ['NODE_ENV unset', undefined],
    ['NODE_ENV=test', 'test'],
    ['NODE_ENV=development', 'development'],
  ])(
    'a production build (%s) has neither the override, the debug API nor the test values',
    async (_label, nodeEnv) => {
      const code = await bundle('production', nodeEnv);
      expect(code.length).toBeGreaterThan(10_000);
      for (const marker of MARKERS) expect(code, marker).not.toContain(marker);
    },
    60_000,
  );

  it('control: a development build of the same sources does (the check can fail)', async () => {
    const code = await bundle('development', 'development');
    expect(code).toContain('__stansworld');
    for (const marker of MARKERS) expect(code, marker).toContain(marker);
  }, 60_000);
});

describe('the scene is its own chunk', () => {
  it('keeps the renderer out of the entry chunk and in a second one', async () => {
    const built = await chunks('production', undefined);
    const entry = built.filter((c) => c.isEntry);
    const rest = built.filter((c) => !c.isEntry);
    expect(entry).toHaveLength(1);
    expect(rest.length).toBeGreaterThanOrEqual(1);
    expect(entry[0].code).not.toContain('WebGLRenderer');
    expect(entry[0].code).not.toContain('InstancedMesh');
    // The control: the same marker is where it should be.
    expect(rest.some((c) => c.code.includes('WebGLRenderer'))).toBe(true);
  }, 60_000);
});

// Strings that only the character runtime and its decoders carry; Three.js's own loaders are
// tree-shaken away from everything that does not import them.
const RUNTIME_STRINGS = ['STANSWORLD_tint_mask', 'decoders/basis/'];
const DECODER_FILES = ['basis_transcoder.js', 'basis_transcoder.wasm'] as const;
const threeBasis = path.join(root, '../../node_modules/three/examples/jsm/libs/basis');

describe('the character runtime is its own chunk and its decoders are files', () => {
  it('keeps the runtime out of the entry, in one chunk of its own, with the decoders beside the app', async () => {
    const out = await built('production', undefined);
    const entry = out.chunks.filter((c) => c.isEntry);
    expect(entry).toHaveLength(1);
    for (const text of [...RUNTIME_STRINGS, 'KTX2Loader', 'GLTFLoader', 'SkeletonUtils']) {
      expect(entry[0].code, text).not.toContain(text);
    }
    for (const text of RUNTIME_STRINGS) {
      // the control: each string is in exactly one chunk, and that is not the entry
      const holders = out.chunks.filter((c) => c.code.includes(text));
      expect(
        holders.map((c) => c.isEntry),
        text,
      ).toEqual([false]);
    }
    for (const name of DECODER_FILES) {
      const asset = out.assets.find((a) => a.fileName === `decoders/basis/${name}`);
      expect(asset, name).toBeDefined();
      const original = await readFile(path.join(threeBasis, name));
      expect(Buffer.from(asset?.bytes ?? []).equals(original), `${name} is copied unchanged`).toBe(
        true,
      );
    }
  }, 60_000);

  it('fits the size budget (gzip): entry, runtime chunk, and app plus decoders', async () => {
    const out = await built('production', undefined);
    const files: BuiltFile[] = [
      ...out.chunks.map((c) => ({
        name: c.fileName,
        kind: c.isEntry
          ? ('entry' as const)
          : c.code.includes('STANSWORLD_tint_mask')
            ? ('runtime' as const)
            : ('other' as const),
        gzipBytes: gzipSync(c.code).length,
      })),
      ...out.assets
        .filter((a) => a.fileName.startsWith('decoders/'))
        .map((a) => ({
          name: a.fileName,
          kind: 'decoder' as const,
          gzipBytes: gzipSync(a.bytes).length,
        })),
    ];
    // printed so the measured numbers can be copied into docs/PERF.md
    console.info('gzip sizes:', files.map((f) => `${f.name}=${f.gzipBytes}`).join(' '));
    expect(checkBudget(files, BUDGET_LIMITS)).toEqual([]);
  }, 60_000);
});
