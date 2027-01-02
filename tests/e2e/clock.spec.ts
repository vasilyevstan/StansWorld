import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

// The committed golden table, evaluated by Chromium's own JavaScript engine through the dev server
// (which transforms the workspace source on request), and compared with the same committed file,
// never with Node's results. The helper module is not part of the package index, so it is not in
// the production bundle.
const goldenPath = fileURLToPath(
  new URL('../../packages/world/golden/clock-sun.json', import.meta.url),
);
const helperPath = fileURLToPath(
  new URL('../../packages/world/src/clock.golden.ts', import.meta.url),
);
const table = JSON.parse(readFileSync(goldenPath, 'utf8')) as { epochMs: number; rows: unknown[] };

interface Result {
  rows: number;
  exact: string[];
  outer: string[];
  tampered: string[];
  tamperedBack: string[];
  wrongElevation: string[];
}

test('the world clock and sun agree with the committed golden table in Chromium', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(
    async ({ url, golden }) => {
      const helper = (await import(/* @vite-ignore */ url)) as {
        goldenFailures: (t: unknown, epochMs: number, angleToleranceDeg?: number) => string[];
      };
      const g = golden as { epochMs: number; rows: { elevationDeg: number }[] };
      return {
        rows: g.rows.length,
        exact: helper.goldenFailures(g, g.epochMs),
        outer: helper.goldenFailures(g, g.epochMs, 0.5),
        // A tampered epoch, one real minute (one world hour) either way, must be caught.
        tampered: helper.goldenFailures(g, g.epochMs + 60_000),
        tamperedBack: helper.goldenFailures(g, g.epochMs - 60_000),
        wrongElevation: helper.goldenFailures(
          { ...g, rows: g.rows.map((r) => ({ ...r, elevationDeg: r.elevationDeg + 0.6 })) },
          g.epochMs,
        ),
      } satisfies Result;
    },
    { url: `/@fs${helperPath}`, golden: table },
  );
  expect(result.rows).toBeGreaterThanOrEqual(24);
  expect(result.exact).toEqual([]);
  expect(result.outer).toEqual([]);
  expect(result.tampered.length).toBeGreaterThan(result.rows);
  expect(result.tamperedBack.length).toBeGreaterThan(0);
  expect(result.wrongElevation.length).toBe(result.rows);
});
