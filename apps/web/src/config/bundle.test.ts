import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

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
];

interface BuiltChunk {
  isEntry: boolean;
  code: string;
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
      output: { type: string; code?: string; isEntry?: boolean }[];
    }[];
    return outputs
      .flatMap((o) => o.output)
      .filter((chunk) => chunk.type === 'chunk')
      .map((chunk) => ({ isEntry: chunk.isEntry === true, code: chunk.code ?? '' }));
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
