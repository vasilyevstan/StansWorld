import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));
// Values no real code contains, so finding one in a bundle can only be the test override.
const OVERRIDE = '{"activityMs":4317,"pingMs":4319,"hiddenSleepMs":4321,"graceMs":4323}';
const MARKERS = ['VITE_STANSWORLD_TEST_TIMERS', '__stansworld', '4317', '4319', '4321', '4323'];

async function bundle(mode: 'production' | 'development'): Promise<string> {
  const saved = { node: process.env.NODE_ENV, timers: process.env.VITE_STANSWORLD_TEST_TIMERS };
  // Vitest runs with NODE_ENV=test, which Vite would treat as a development build.
  process.env.NODE_ENV = mode;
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
      output: { type: string; code?: string }[];
    }[];
    return outputs
      .flatMap((o) => o.output)
      .filter((chunk) => chunk.type === 'chunk')
      .map((chunk) => chunk.code)
      .join('\n');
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
  it('a production build has neither the override, the debug API nor the test values', async () => {
    const code = await bundle('production');
    expect(code.length).toBeGreaterThan(10_000);
    for (const marker of MARKERS) expect(code, marker).not.toContain(marker);
  }, 60_000);

  it('control: a development build of the same sources does (the check can fail)', async () => {
    const code = await bundle('development');
    for (const marker of MARKERS) expect(code, marker).toContain(marker);
  }, 60_000);
});
