// This file runs in its own project, on its own server and data directory (playwright.config.ts):
// one server and one database for every spec would give a spawn, which comes from the character
// id, to the players of world.spec.ts that depends on how many characters this file made first
// (CI run 53259555196: three world tests failed with the characters made here in front of them).
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestWorld, groundY, loadWorld } from '@stansworld/world';
import type { Snapshot } from '../../apps/web/src/debug/snapshot';
import type { RenderCounters } from '../../apps/web/src/render';
import {
  BANDS,
  expectedTextureBytes,
  ktx2Layout,
  loadOracle,
  type Band,
  type Oracle,
} from './oracle';

// The character runtime in a real browser (M1d-c1). Every oracle here is independent of the
// runtime's own bookkeeping: the committed glTF read by the pipeline's reader (positions, clips,
// triangles, material classes), the KTX2 headers, the network log, and `renderer.info` (through
// the scene's counters). A control is the same function run on a bad input, never a mutant.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const assetDir = path.join(repoRoot, 'tests/fixtures/assets');
const packUrl = (stem: string) => `/@fs${assetDir}/characters/${stem}.gltf`;
const PACK_A = packUrl('runtime_a');
const PACK_B = packUrl('runtime_b');
const world = loadWorld(createTestWorld('a'));
const POLL = { timeout: 25_000 };
const MIB = 1024 * 1024;
// `renderer.info.memory.textures` also counts what is not a map. Found by intercepting
// texStorage2D on this Chromium: a skeleton's bone texture (8x8 RGBA32F, one per instance) and one
// 16x16 RG16F texture three allocates on its first draw of a skinned mesh and keeps.
const BONE_TEXTURE = 1;
const RENDERER_ONE_OFF = 1;

interface LedgerEntry {
  url: string;
  format: string;
  bytes: number;
}
interface Ledger {
  entries: LedgerEntry[];
  count: number;
  bytes: number;
  extraBytes: number;
  format: string;
  assets: number;
  mergedGeometries: number;
  instances: number;
}
type Vec3 = [number, number, number];
interface SpawnOptions {
  pack: string;
  band: Band;
  at: { x: number; y: number; z: number };
  parts?: string[];
  merge?: boolean;
  culled?: boolean;
}
interface Hooks {
  spawnCharacter(o: SpawnOptions): Promise<number>;
  setCharacterBand(id: number, band: Band): Promise<void>;
  playCharacter(id: number, clip: string, fadeS: number): Promise<void>;
  seekCharacter(id: number, clip: string, t: number): Promise<void>;
  advanceCharacter(id: number, s: number): Promise<void>;
  freezeCharacter(id: number, on: boolean): Promise<void>;
  jointWorld(id: number, joint?: string): Promise<Record<string, Vec3>>;
  jointRotation(id: number, joint: string): Promise<[number, number, number, number]>;
  disposeCharacter(id: number): Promise<void>;
  disposeAllCharacters(): Promise<void>;
  characterLedger(): Promise<Ledger>;
  addLedgerBytes(n: number): Promise<void>;
  captureRegion(x: number, y: number, w: number, h: number): Promise<void>;
  diffRegion(): Promise<number>;
  bindSphereOf(
    id: number,
  ): Promise<{ x: number; y: number; z: number; radius: number; inFrustum: boolean }>;
}
type Win = {
  __stansworld?: {
    snapshot(): Snapshot;
    characters: Hooks;
    render: {
      counters(): RenderCounters | undefined;
      setCameraYaw(rad: number): void;
      project(
        x: number,
        y: number,
        z: number,
      ): { x: number; y: number; front: boolean } | undefined;
    };
  };
};

// One call of a hook, by name; the page's promise is awaited.
function call<K extends keyof Hooks>(page: Page, name: K, ...args: Parameters<Hooks[K]>) {
  return page.evaluate(
    ([n, a]) =>
      (
        (window as unknown as Win).__stansworld?.characters as unknown as Record<
          string,
          (...x: unknown[]) => unknown
        >
      )[n as string](...(a as unknown[])),
    [name, args] as const,
  ) as Promise<Awaited<ReturnType<Hooks[K]>>>;
}

const counters = (page: Page) =>
  page.evaluate(() => (window as unknown as Win).__stansworld?.render.counters() ?? null);
const ownPose = async (page: Page) => {
  const snap = await page.evaluate(() => (window as unknown as Win).__stansworld?.snapshot());
  if (!snap?.own) throw new Error(`no own pose in state ${snap?.state}`);
  return snap.own;
};
const project = (page: Page, x: number, y: number, z: number) =>
  page.evaluate(([a, b, c]) => (window as unknown as Win).__stansworld?.render.project(a, b, c), [
    x,
    y,
    z,
  ] as const);

async function framesNow(page: Page): Promise<number> {
  return (await counters(page))?.framesRendered ?? -1;
}

// Waits for `n` more frames; the message says where the frame counter stood.
async function nextFrames(page: Page, n = 2): Promise<RenderCounters> {
  const start = await framesNow(page);
  await expect
    .poll(async () => (await framesNow(page)) - start, {
      ...POLL,
      message: `waiting for ${n} frames after frame ${start}`,
    })
    .toBeGreaterThanOrEqual(n);
  return (await counters(page)) as RenderCounters;
}

async function joinWorld(browser: Browser, name: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const console_: string[] = [];
  page.on('console', (m) => {
    // The browser's own performance notes about a pixel read are not the runtime's warnings.
    if (/GL Driver Message .*GPU stall due to ReadPixels/.test(m.text())) return;
    if (m.type() === 'warning' || m.type() === 'error') console_.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => console_.push(`pageerror: ${e.message}`));
  await page.goto('/');
  await expect(page.locator('[data-role=roster]')).toBeAttached();
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'New character' }).click();
  const row = page
    .locator('[data-character]')
    .filter({ has: page.locator('[data-role=name]', { hasText: new RegExp(`^${name}$`) }) });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Enter world' }).click();
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => (window as unknown as Win).__stansworld?.snapshot().state)) ??
        'starting',
      POLL,
    )
    .toBe('world');
  await page.evaluate(() => {
    setInterval(() => window.dispatchEvent(new MouseEvent('mousedown')), 300);
  });
  await expect
    .poll(async () => (await framesNow(page)) > 2, { ...POLL, message: 'the scene draws frames' })
    .toBe(true);
  await page.evaluate(() => (window as unknown as Win).__stansworld?.render.setCameraYaw(0));
  return { context, page, console_ };
}

// A place in view of a camera that looks along +z behind the player: to the right and ahead.
async function placeInView(
  page: Page,
  dx = 1.2,
  dz = 3,
): Promise<{ x: number; y: number; z: number }> {
  const own = await ownPose(page);
  const x = own.x + dx;
  const z = own.z + dz;
  return { x, y: groundY(world, x, z), z };
}

async function withPlayer<T>(
  browser: Browser,
  name: string,
  body: (p: { page: Page; context: BrowserContext; console_: string[] }) => Promise<T>,
): Promise<T> {
  const p = await joinWorld(browser, name);
  try {
    return await body(p);
  } finally {
    const leave = p.page.getByRole('button', { name: 'Back to title' });
    if (await leave.isVisible().catch(() => false)) await leave.click().catch(() => undefined);
    await removeCharacter(p.context, name, new URL(p.page.url()).origin);
    await p.context.close();
  }
}

// Waits until the character sleeps on the server, so its awake slot is free, then deletes it.
async function removeCharacter(
  context: BrowserContext,
  name: string,
  origin: string,
): Promise<void> {
  const mine = async () => {
    const res = await context.request.get('/api/me');
    const body = (await res.json()) as {
      characters: { id: number; name: string; state: string }[];
    };
    return body.characters.find((c) => c.name === name);
  };
  await expect
    .poll(async () => (await mine())?.state, {
      ...POLL,
      message: `waiting for ${name} to be asleep on the server`,
    })
    .toBe('asleep');
  const c = await mine();
  const res = await context.request.delete(`/api/characters/${c!.id}`, {
    headers: { origin },
  });
  expect(res.status(), `deleting ${name}`).toBe(204);
}

const oracles = new Map<string, Promise<Oracle>>();
const oracleOf = (stem: string) => {
  if (!oracles.has(stem))
    oracles.set(stem, loadOracle(path.join(assetDir, 'characters', `${stem}.gltf`)));
  return oracles.get(stem) as Promise<Oracle>;
};

// ---- T1: two packs, one atlas ------------------------------------------------------------------

interface ShareReport {
  requests: Map<string, number>;
  textureCount: number;
  textureBytes: number;
  textureFormat: string;
  gpuDelta: number;
  ledger: Ledger;
}

// Spawns pack A then pack B (the second pack served by `tamper` when given), and reports what
// crossed the network and what is resident.
async function measureShare(
  browser: Browser,
  name: string,
  tamper?: (page: Page) => Promise<void>,
): Promise<ShareReport> {
  return withPlayer(browser, name, async ({ page }) => {
    const requests = new Map<string, number>();
    page.on('request', (r) => {
      if (r.url().endsWith('.ktx2')) requests.set(r.url(), (requests.get(r.url()) ?? 0) + 1);
    });
    await tamper?.(page);
    const before = await nextFrames(page);
    const at = await placeInView(page);
    await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at });
    await call(page, 'spawnCharacter', { pack: PACK_B, band: 'lod0', at: { ...at, x: at.x + 1 } });
    const after = await nextFrames(page);
    return {
      requests,
      textureCount: after.textureCount,
      textureBytes: after.textureBytes,
      textureFormat: after.textureFormat,
      gpuDelta: after.textures - before.textures,
      ledger: await call(page, 'characterLedger'),
    };
  });
}

test('T1 two packs of one atlas: one request per map, four textures resident, bytes from the KTX2 levels', async ({
  browser,
}) => {
  const report = await measureShare(browser, 'Tessa');
  const uris = (await oracleOf('runtime_a')).textureUris();
  const expected = uris.map((u) =>
    new URL(u, `http://x${PACK_A}`).pathname.replace(/^.*\/tex\//, ''),
  );
  expect(expected).toHaveLength(4);
  const byFile = [...report.requests.entries()].map(([url, n]) => [
    url.replace(/^.*\/tex\//, ''),
    n,
  ]);
  expect(byFile.sort(), 'one request per distinct map').toEqual(expected.map((f) => [f, 1]).sort());
  expect(report.textureCount, 'the ledger counts four textures').toBe(4);
  expect(
    report.gpuDelta,
    'renderer.info.memory.textures: four maps, a bone texture per instance',
  ).toBe(4 + 2 * BONE_TEXTURE + RENDERER_ONE_OFF);
  expect(report.ledger.assets, 'two packs are resident').toBe(2);

  // Bytes: each texture's own format and the header of its file, summed; the page's total and
  // format label must agree (no test names a format: it is whatever this browser uploaded).
  let total = 0;
  for (const entry of report.ledger.entries) {
    const file = path.join(assetDir, 'tex', entry.url.replace(/^.*\/tex\//, ''));
    const layout = ktx2Layout(file);
    const want = expectedTextureBytes(entry.format, layout.width, layout.height, layout.levels);
    expect(entry.bytes, `${entry.url} as ${entry.format}`).toBe(want);
    total += want;
  }
  const page = report;
  expect(page.ledger.bytes).toBe(total);
  expect(
    page.textureBytes,
    'render.counters.textureBytes is the sum read from the KTX2 files',
  ).toBe(total);
  expect(page.textureFormat, 'render.counters.textureFormat').toBe(
    [...new Set(report.ledger.entries.map((e) => e.format))].sort().join('+'),
  );
  expect(page.ledger.format).toBe(
    [...new Set(report.ledger.entries.map((e) => e.format))].sort().join('+'),
  );
});

test('T1 control: a byte-identical copy of one map at another URL is fetched and held twice', async ({
  browser,
}) => {
  const original = 'ab85b81970596a4c.ktx2';
  const copy = 'copy-of-ab85b81970596a4c.ktx2';
  const report = await measureShare(browser, 'Tessb', async (page) => {
    await page.route('**/characters/runtime_b.gltf', async (route) => {
      const response = await route.fetch();
      const text = (await response.text()).replaceAll(original, copy);
      await route.fulfill({ response, body: text });
    });
    await page.route(`**/tex/${copy}`, async (route) => {
      const url = route.request().url().replace(copy, original);
      await route.fulfill({ response: await route.fetch({ url }) });
    });
  });
  expect(report.requests.size, 'five distinct map URLs were fetched').toBe(5);
  expect(report.textureCount).toBe(5);
  expect(report.gpuDelta, 'five maps, a bone texture per instance').toBe(
    5 + 2 * BONE_TEXTURE + RENDERER_ONE_OFF,
  );
});

// A pack whose tint-mask extension names no texture, or one that does not exist, is refused with
// the typed error (its message names the extension) and leaves nothing behind.
for (const [label, make, reason] of [
  ['names no texture', () => ({}), /STANSWORLD_tint_mask names no texture/],
  [
    'names a texture index equal to the texture count',
    (count: number) => ({ tintMaskTexture: { index: count } }),
    /STANSWORLD_tint_mask texture index \d+ is out of range \(\d+ textures\)/,
  ],
] as const) {
  test(`T1 a pack whose tint-mask extension ${label} is refused and leaves nothing loaded`, async ({
    browser,
  }) => {
    await withPlayer(browser, 'Tessu', async ({ page }) => {
      await page.route('**/characters/runtime_a.gltf', async (route) => {
        const response = await route.fetch();
        const json = JSON.parse(await response.text());
        for (const m of json.materials ?? [])
          if (m.extensions?.STANSWORLD_tint_mask)
            m.extensions.STANSWORLD_tint_mask = make(json.textures.length);
        await route.fulfill({ response, body: JSON.stringify(json) });
      });
      await expect(
        call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at: await placeInView(page) }),
      ).rejects.toThrow(reason);
      const ledger = await call(page, 'characterLedger');
      expect({ count: ledger.count, assets: ledger.assets, instances: ledger.instances }).toEqual({
        count: 0,
        assets: 0,
        instances: 0,
      });
    });
  });
}

// ---- T2: skinning and clips ----------------------------------------------------------------------

const JOINT_TOLERANCE = 1e-4;

// The largest gap between the page's joint positions and the oracle's, for one band, clip and time.
async function poseGap(
  page: Page,
  id: number,
  oracle: Oracle,
  band: Band,
  clip: string,
  t: number,
) {
  await call(page, 'seekCharacter', id, clip, t);
  const seen = await call(page, 'jointWorld', id);
  const want = oracle.jointPositions(band, clip, t);
  let worst = 0;
  let where = '';
  for (const [joint, position] of Object.entries(want)) {
    const got = seen[joint];
    if (!got) return { worst: Infinity, where: `joint ${joint} is not in the page's skeleton` };
    for (let k = 0; k < 3; k++) {
      const gap = Math.abs(got[k] - position[k]);
      if (gap > worst) {
        worst = gap;
        where = `${band} ${clip} t=${t} ${joint}[${'xyz'[k]}]: page ${got[k]}, glTF ${position[k]}`;
      }
    }
  }
  return { worst, where };
}

test('T2 every joint of every band is where the glTF animation puts it, at the first, middle and last key', async ({
  browser,
}) => {
  const oracle = await oracleOf('runtime_a');
  await withPlayer(browser, 'Tessc', async ({ page }) => {
    const at = await placeInView(page);
    for (const band of BANDS) {
      const id = await call(page, 'spawnCharacter', { pack: PACK_A, band, at });
      for (const clip of oracle.clips) {
        const times = oracle.keyTimes(clip);
        for (const t of [times[0], times[Math.floor(times.length / 2)], times[times.length - 1]]) {
          const { worst, where } = await poseGap(page, id, oracle, band, clip, t);
          expect(worst, where).toBeLessThan(JOINT_TOLERANCE);
        }
      }
      await call(page, 'disposeCharacter', id);
    }
  });
});

test('T2 control: a stopped mixer does not reach the middle key, so the same check fails', async ({
  browser,
}) => {
  const oracle = await oracleOf('runtime_a');
  await withPlayer(browser, 'Tessd', async ({ page }) => {
    const at = await placeInView(page);
    const id = await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at });
    await call(page, 'freezeCharacter', id, true);
    const middle = oracle.keyTimes('slide')[1];
    const { worst } = await poseGap(page, id, oracle, 'lod0', 'slide', middle);
    expect(worst, 'the frozen pose is five metres from the animated one').toBeGreaterThan(4);
  });
});

// A joint's pixels: the lod0 hand waves, so a region around the body changes when the clip moves.
const PIXEL_FLOOR = 40;

async function waveDiff(page: Page, frozen: boolean, oracle: Oracle): Promise<number> {
  const at = await placeInView(page, 0.6, 2.2);
  const id = await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at });
  await call(page, 'seekCharacter', id, 'wave', 0);
  await nextFrames(page);
  const hand = (await call(page, 'jointWorld', id, 'j05_hand_l'))['j05_hand_l'];
  const centre = await project(page, at.x + hand[0], at.y + hand[1], at.z - hand[2]);
  const size = page.viewportSize() as { width: number; height: number };
  const x = Math.max(0, Math.round((centre?.x ?? 0) - 120));
  const y = Math.max(0, Math.round((centre?.y ?? 0) - 120));
  await call(
    page,
    'captureRegion',
    x,
    y,
    Math.min(240, size.width - x),
    Math.min(240, size.height - y),
  );
  await call(page, 'freezeCharacter', id, frozen);
  await call(page, 'seekCharacter', id, 'wave', oracle.keyTimes('wave')[1]);
  const diff = await call(page, 'diffRegion');
  await call(page, 'disposeCharacter', id);
  return diff;
}

test('T2 the pixels move with the clip', async ({ browser }) => {
  const oracle = await oracleOf('runtime_a');
  await withPlayer(browser, 'Tesse', async ({ page }) => {
    const moved = await waveDiff(page, false, oracle);
    expect(
      moved,
      'pixels that differ between the first and the middle key of wave',
    ).toBeGreaterThan(PIXEL_FLOOR);
    const still = await waveDiff(page, true, oracle);
    expect(still, 'control: the stopped mixer changes no pixel').toBe(0);
  });
});

function angleBetween(a: number[], b: number[]): number {
  const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return 2 * Math.acos(Math.min(1, dot));
}

test('T2 play fades from one clip to the next: half way is between, the end is the new clip', async ({
  browser,
}) => {
  const oracle = await oracleOf('runtime_a');
  const FADE = 0.4;
  await withPlayer(browser, 'Tessf', async ({ page }) => {
    const at = await placeInView(page);
    const id = await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at });
    const mid = oracle.keyTimes('wave')[1];
    await call(page, 'seekCharacter', id, 'wave', mid);
    const waving = await call(page, 'jointRotation', id, 'j05_hand_l');
    const rest = oracle.jointRotation('idle', 'j05_hand_l', 0);
    const full = angleBetween(waving, rest);
    expect(full, 'the wave moves the hand').toBeGreaterThan(0.5);

    await call(page, 'playCharacter', id, 'idle', FADE);
    await call(page, 'advanceCharacter', id, FADE / 2);
    const halfway = angleBetween(await call(page, 'jointRotation', id, 'j05_hand_l'), rest);
    expect(halfway, 'half way: still away from rest').toBeGreaterThan(0.01);
    expect(halfway, 'half way: nearer to rest than the wave was').toBeLessThan(full - 0.01);

    await call(page, 'advanceCharacter', id, FADE / 2 + 0.01);
    const end = await call(page, 'jointWorld', id);
    const want = oracle.jointPositions('lod0', 'idle', FADE + 0.01);
    for (const [joint, position] of Object.entries(want))
      for (let k = 0; k < 3; k++)
        expect(
          Math.abs(end[joint][k] - position[k]),
          `${joint}[${'xyz'[k]}] at the end of the fade`,
        ).toBeLessThan(JOINT_TOLERANCE);
  });
});

test('T2 a clip that names a joint this band has lost neither throws nor warns; the result is the rest of the band', async ({
  browser,
}) => {
  const oracle = await oracleOf('runtime_a');
  await withPlayer(browser, 'Tessg', async ({ page, console_ }) => {
    const at = await placeInView(page);
    const lost = await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod2', at });
    expect(oracle.jointNames('lod2'), 'lod2 has no hand').not.toContain('j05_hand_l');
    const mid = oracle.keyTimes('wave')[1];
    for (const t of [0, mid]) {
      const { worst, where } = await poseGap(page, lost, oracle, 'lod2', 'wave', t);
      expect(worst, where).toBeLessThan(JOINT_TOLERANCE);
    }
    const lod2Mid = await call(page, 'jointWorld', lost);
    const lod2Rest = oracle.jointPositions('lod2', 'idle', 0);
    for (const [joint, position] of Object.entries(lod2Rest))
      expect(lod2Mid[joint][1], `${joint} does not move under wave`).toBeCloseTo(position[1], 3);
    // the control: the band that still has the hand does move it under the same clip
    const kept = await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at });
    await call(page, 'seekCharacter', kept, 'wave', mid);
    const hand = await call(page, 'jointRotation', kept, 'j05_hand_l');
    const handRest = oracle.jointRotation('idle', 'j05_hand_l', 0);
    expect(angleBetween(hand, handRest), 'the hand turns under wave (radians)').toBeGreaterThan(
      0.05,
    );
    expect(console_, 'no warning or error reached the console').toEqual([]);
  });
});

// ---- T3: draw calls and triangles per band ---------------------------------------------------------

interface Cost {
  draws: number;
  triangles: number;
}

// The change of the scene's draw calls and triangles when one instance is added.
async function costOf(page: Page, options: Omit<SpawnOptions, 'at'>): Promise<Cost> {
  const before = await nextFrames(page);
  const id = await call(page, 'spawnCharacter', { ...options, at: await placeInView(page) });
  const after = await nextFrames(page);
  await call(page, 'disposeCharacter', id);
  return {
    draws: after.drawCalls - before.drawCalls,
    triangles: after.triangles - before.triangles,
  };
}

test('T3 one instance costs one draw call per material class and exactly its triangles, in every band', async ({
  browser,
}) => {
  const oracle = await oracleOf('runtime_a');
  await withPlayer(browser, 'Tessh', async ({ page }) => {
    const seen: number[] = [];
    for (const band of BANDS) {
      const cost = await costOf(page, { pack: PACK_A, band });
      seen.push(cost.draws);
      expect(cost.draws, `${band} draw calls`).toBe(oracle.classCount(band));
      expect(cost.triangles, `${band} triangles`).toBe(oracle.triangles(band));
    }
    expect(seen, 'the plan: three, three, two, one (by band H, 0, 1, 2)').toEqual([3, 3, 2, 1]);
  });
});

test('T3 a part subset keeps the draw-call bound and removes exactly the removed triangles', async ({
  browser,
}) => {
  const oracle = await oracleOf('runtime_a');
  await withPlayer(browser, 'Tessi', async ({ page }) => {
    const subset = oracle.parts.filter((p) => !p.includes('hair') && !p.includes('visor'));
    const all = await costOf(page, { pack: PACK_A, band: 'lod0' });
    const some = await costOf(page, { pack: PACK_A, band: 'lod0', parts: subset });
    expect(some.draws).toBe(oracle.classCount('lod0', subset));
    expect(some.draws).toBeLessThanOrEqual(all.draws);
    expect(all.triangles - some.triangles).toBe(
      oracle.triangles('lod0') - oracle.triangles('lod0', subset),
    );
    expect(some.triangles).toBe(oracle.triangles('lod0', subset));
  });
});

test('T3 control: an unmerged instance costs one draw call per part, which the oracle refuses', async ({
  browser,
}) => {
  const oracle = await oracleOf('runtime_a');
  await withPlayer(browser, 'Tessj', async ({ page }) => {
    const cost = await costOf(page, { pack: PACK_A, band: 'lod0', merge: false });
    expect(cost.draws).toBe(oracle.partCount('lod0'));
    expect(cost.draws).not.toBe(oracle.classCount('lod0'));
    expect(cost.triangles, 'the same triangles, more calls').toBe(oracle.triangles('lod0'));
  });
});

test('T3 changing the band at run time changes the cost to the new band', async ({ browser }) => {
  const oracle = await oracleOf('runtime_a');
  await withPlayer(browser, 'Tessk', async ({ page }) => {
    const before = await nextFrames(page);
    const id = await call(page, 'spawnCharacter', {
      pack: PACK_A,
      band: 'lodH',
      at: await placeInView(page),
    });
    await call(page, 'setCharacterBand', id, 'lod2');
    const after = await nextFrames(page);
    expect(after.drawCalls - before.drawCalls).toBe(oracle.classCount('lod2'));
    expect(after.triangles - before.triangles).toBe(oracle.triangles('lod2'));
  });
});

// ---- T4: creation and disposal ---------------------------------------------------------------------

interface Resident {
  geometries: number;
  textures: number;
  ledger: Ledger;
}

async function resident(page: Page): Promise<Resident> {
  const c = await nextFrames(page);
  return {
    geometries: c.geometries,
    textures: c.textures,
    ledger: await call(page, 'characterLedger'),
  };
}

// `cycles` create-and-dispose rounds; `leak` rounds do not dispose. Returns what stays resident.
async function cycle(
  page: Page,
  cycles: number,
  leak = 0,
): Promise<{ base: Resident; end: Resident }> {
  const base = await resident(page);
  const at = await placeInView(page);
  for (let i = 0; i < cycles; i++) {
    const id = await call(page, 'spawnCharacter', {
      pack: i % 2 ? PACK_B : PACK_A,
      band: BANDS[i % BANDS.length],
      at,
      parts: i % 3 === 0 ? ['body'] : undefined,
    });
    if (i >= leak) await call(page, 'disposeCharacter', id);
  }
  return { base, end: await resident(page) };
}

function residue(r: { base: Resident; end: Resident }): string[] {
  const out: string[] = [];
  if (r.end.geometries !== r.base.geometries)
    out.push(`geometries ${r.base.geometries} -> ${r.end.geometries}`);
  if (r.end.textures !== r.base.textures + RENDERER_ONE_OFF)
    out.push(
      `textures ${r.base.textures} -> ${r.end.textures} (expected ${r.base.textures + RENDERER_ONE_OFF})`,
    );
  const l = r.end.ledger;
  for (const key of ['count', 'bytes', 'assets', 'mergedGeometries', 'instances'] as const)
    if (l[key] !== 0) out.push(`ledger.${key} = ${l[key]}`);
  return out;
}

test('T4 fifty create and dispose rounds return every counter to where it started', async ({
  browser,
}) => {
  await withPlayer(browser, 'Tessl', async ({ page }) => {
    expect(residue(await cycle(page, 50))).toEqual([]);
  });
});

test('T4 control: instances that are not disposed leave the counters high', async ({ browser }) => {
  await withPlayer(browser, 'Tessm', async ({ page }) => {
    const left = residue(await cycle(page, 6, 6));
    expect(left.length, left.join('; ')).toBeGreaterThan(0);
  });
});

test('T4 disposing twice is harmless and using a disposed instance throws the typed error', async ({
  browser,
}) => {
  await withPlayer(browser, 'Tessn', async ({ page }) => {
    const id = await call(page, 'spawnCharacter', {
      pack: PACK_A,
      band: 'lod0',
      at: await placeInView(page),
    });
    await call(page, 'disposeCharacter', id);
    await call(page, 'disposeCharacter', id);
    await expect(call(page, 'playCharacter', id, 'idle', 0)).rejects.toThrow(/disposed/);
    await expect(call(page, 'setCharacterBand', id, 'lod1')).rejects.toThrow(/disposed/);
    expect((await call(page, 'characterLedger')).instances).toBe(0);
  });
});

// ---- T2 and T4 additions -----------------------------------------------------------------------------

test('T2 a playing character moves with the running scene, with no advance from the test', async ({
  browser,
}) => {
  await withPlayer(browser, 'Tessp', async ({ page }) => {
    const id = await call(page, 'spawnCharacter', {
      pack: PACK_A,
      band: 'lod0',
      at: await placeInView(page),
    });
    await call(page, 'playCharacter', id, 'wave', 0);
    const start = await call(page, 'jointRotation', id, 'j05_hand_l');
    await expect
      .poll(
        async () => angleBetween(await call(page, 'jointRotation', id, 'j05_hand_l'), start) > 0.05,
        { ...POLL, message: `the hand of a playing wave never left its first rotation ${start}` },
      )
      .toBe(true);
    await call(page, 'disposeCharacter', id);
  });
});

test('T4 a pack that stays loaded does not grow while other instances come and go', async ({
  browser,
}) => {
  await withPlayer(browser, 'Tessq', async ({ page }) => {
    const at = await placeInView(page);
    const keep = await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at });
    await nextFrames(page);
    const base = await resident(page);
    for (let i = 0; i < 12; i++) {
      const id = await call(page, 'spawnCharacter', {
        pack: PACK_A,
        band: BANDS[i % BANDS.length],
        at,
        parts: i % 3 === 0 ? ['body'] : undefined,
      });
      if (i === 0)
        expect(
          (await call(page, 'characterLedger')).assets,
          'two instances of one pack share one loaded pack',
        ).toBe(1);
      await nextFrames(page);
      await call(page, 'disposeCharacter', id);
    }
    const end = await resident(page);
    expect(end.geometries, 'geometries').toBe(base.geometries);
    expect(end.textures, 'textures').toBe(base.textures);
    expect(end.ledger.mergedGeometries, 'merged geometries').toBe(base.ledger.mergedGeometries);
    expect(end.ledger.instances, 'instances').toBe(1);
    await call(page, 'disposeCharacter', keep);
  });
});

// ---- T5: what loads, and when ------------------------------------------------------------------------

test('T5 the runtime and the decoders are fetched at the first pack, not before', async ({
  browser,
}) => {
  await withPlayer(browser, 'Tesso', async ({ page }) => {
    const loaded: string[] = [];
    page.on('request', (r) => {
      if (/character-runtime|\/decoders\/basis\/|\.ktx2|\.gltf/.test(r.url())) loaded.push(r.url());
    });
    await nextFrames(page);
    expect(loaded, 'nothing of the runtime before the first pack').toEqual([]);
    await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at: await placeInView(page) });
    expect(
      loaded.some((u) => u.includes('character-runtime')),
      'the runtime module',
    ).toBe(true);
    expect(
      loaded.some((u) => u.includes('/decoders/basis/basis_transcoder.wasm')),
      'the transcoder',
    ).toBe(true);
    expect(loaded.filter((u) => u.endsWith('.ktx2'))).toHaveLength(4);
  });
});

for (const [label, base] of [
  ['development server', 'http://127.0.0.1:5401'],
  ['production preview', 'http://127.0.0.1:5402'],
] as const) {
  test(`T5 the basis transcoder is served as wasm by the ${label}`, async ({ request }) => {
    const wasm = await request.get(`${base}/decoders/basis/basis_transcoder.wasm`);
    expect(wasm.status()).toBe(200);
    expect(wasm.headers()['content-type']).toContain('application/wasm');
    const bytes = await wasm.body();
    const original = readFileSync(
      path.join(repoRoot, 'node_modules/three/examples/jsm/libs/basis/basis_transcoder.wasm'),
    );
    expect(Buffer.compare(bytes, original), 'the same bytes as the installed three').toBe(0);
    const js = await request.get(`${base}/decoders/basis/basis_transcoder.js`);
    expect(js.status()).toBe(200);
    expect(js.headers()['content-type']).toMatch(/javascript/);
  });
}

test('T5 production: the title loads one script, and the runtime, its decoders and the assets are never requested by the app', async ({
  browser,
}) => {
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1:5402' });
  const page = await context.newPage();
  const scripts: string[] = [];
  const forbidden: string[] = [];
  page.on('request', (r) => {
    if (r.resourceType() === 'script') scripts.push(r.url());
    if (/\/decoders\/|\.ktx2|\.gltf|character-runtime/.test(r.url())) forbidden.push(r.url());
  });
  try {
    await page.goto('/');
    await expect(page.locator('[data-role=roster]')).toBeAttached();
    expect(scripts, 'only the entry script before the world').toHaveLength(1);
    expect(forbidden).toEqual([]);
  } finally {
    await context.close();
  }
});

// ---- T6: the texture tier ---------------------------------------------------------------------------

async function frozenFrames(page: Page): Promise<number> {
  const first = await framesNow(page);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let n = 0;
        const tick = () => (++n < 12 ? requestAnimationFrame(tick) : resolve());
        requestAnimationFrame(tick);
      }),
  );
  return (await framesNow(page)) - first;
}

test('T6 a texture total over the tier cap shows the alert and stops the frames', async ({
  browser,
}) => {
  await withPlayer(browser, 'Tessp', async ({ page }) => {
    await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at: await placeInView(page) });
    await call(page, 'addLedgerBytes', 300 * MIB);
    await expect(
      page.getByRole('alert').filter({ hasText: 'unsupported texture tier' }),
    ).toBeVisible(POLL);
    expect(await frozenFrames(page), 'frames advanced after the alert').toBe(0);
  });
});

test('T6 control: a total inside the cap shows no alert and the frames go on', async ({
  browser,
}) => {
  await withPlayer(browser, 'Tessq', async ({ page }) => {
    await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at: await placeInView(page) });
    await call(page, 'addLedgerBytes', 200 * MIB);
    expect(await frozenFrames(page), 'frames advanced').toBeGreaterThan(2);
    await expect(
      page.getByRole('alert').filter({ hasText: 'unsupported texture tier' }),
    ).toHaveCount(0);
  });
});

// ---- T7: skinned bounds ---------------------------------------------------------------------------------

// The slide clip lifts the root five metres. The instance stands that far below where it is
// posed: its bind-pose bounding sphere is below the screen, its posed mesh is in view.
async function slideDiff(
  page: Page,
  oracle: Oracle,
  culled: boolean,
): Promise<{ diff: number; offscreen: boolean }> {
  const lift =
    oracle.jointPositions('lod0', 'slide', oracle.keyTimes('slide')[1]).j00_root[1] -
    oracle.jointPositions('lod0', 'slide', 0).j00_root[1];
  expect(lift, 'the slide clip lifts the root').toBeGreaterThan(4);
  // Close to the camera, so five metres of height are more than the screen: the bind sphere is
  // below it while the posed mesh is in view. How far the camera stands behind the player depends
  // on what is behind him (it is pulled in by an obstacle), so the place is picked from where the
  // camera stands: the first distance ahead of it that puts the sphere below the screen and the
  // posed mesh on it.
  const size = page.viewportSize() as { width: number; height: number };
  const height = size.height;
  let chosen: { id: number; at: { x: number; y: number; z: number } } | undefined;
  let posed: { x: number; y: number; front: boolean } | undefined;
  const tried: string[] = [];
  const camera = (await nextFrames(page)).camera;
  const own = await ownPose(page);
  for (const ahead of [2.5, 2, 1.5, 3, 3.5, 1, 4]) {
    const view = await placeInView(page, 0.8, camera.z + ahead - own.z);
    const at = { x: view.x, y: view.y - lift + 0.6, z: view.z };
    const id = await call(page, 'spawnCharacter', { pack: PACK_A, band: 'lod0', at, culled });
    await call(page, 'seekCharacter', id, 'slide', 0);
    await nextFrames(page, 3);
    const sphere = await bindSphere(page, id);
    const top = await project(page, sphere.x, sphere.y + sphere.radius, sphere.z);
    const outside = sphere.inFrustum === false;
    const belowScreen = !top || !top.front || top.y > height + 5;
    const candidate = (await project(page, at.x, at.y + lift + 0.6, at.z)) ?? undefined;
    const inView =
      candidate !== undefined &&
      candidate.front &&
      candidate.x > 100 &&
      candidate.x < size.width - 100 &&
      candidate.y > 100 &&
      candidate.y < height - 100;
    tried.push(
      `${ahead} m ahead of the camera: sphere outside frustum ${outside} (inFrustum ${sphere.inFrustum}), below screen ${belowScreen}, posed point ${
        candidate ? `${candidate.x.toFixed(0)},${candidate.y.toFixed(0)}` : 'absent'
      } in view ${inView}`,
    );
    if (outside && belowScreen && inView) {
      chosen = { id, at };
      posed = candidate;
      break;
    }
    await call(page, 'disposeCharacter', id);
  }
  if (!chosen || !posed)
    throw new Error(`no camera distance satisfies the T7 preconditions:\n${tried.join('\n')}`);
  const { id } = chosen;
  const x = Math.max(0, Math.round(posed.x - 100));
  const y = Math.max(0, Math.round(posed.y - 100));
  await call(
    page,
    'captureRegion',
    x,
    y,
    Math.min(200, size.width - x),
    Math.min(200, size.height - y),
  );
  await call(page, 'seekCharacter', id, 'slide', oracle.keyTimes('slide')[1]);
  const diff = await call(page, 'diffRegion');
  await call(page, 'disposeCharacter', id);
  return { diff, offscreen: true };
}

const bindSphere = (page: Page, id: number) => call(page, 'bindSphereOf', id);

test('T7 a posed skinned mesh stays drawn when its bind-pose sphere is outside the frustum', async ({
  browser,
}) => {
  const oracle = await oracleOf('runtime_a');
  await withPlayer(browser, 'Tessr', async ({ page }) => {
    const run = await slideDiff(page, oracle, false);
    expect(run.offscreen, 'precondition: the bind-pose sphere is below the view').toBe(true);
    expect(run.diff, 'pixels the posed mesh adds').toBeGreaterThan(PIXEL_FLOOR);
  });
});

test('T7 the frustum reading agrees with the camera: a character placed in view is inside it', async ({
  browser,
}) => {
  await withPlayer(browser, 'Tessv', async ({ page }) => {
    const id = await call(page, 'spawnCharacter', {
      pack: PACK_A,
      band: 'lod0',
      at: await placeInView(page),
    });
    await nextFrames(page, 3);
    const sphere = await bindSphere(page, id);
    const centre = await project(page, sphere.x, sphere.y, sphere.z);
    expect(centre?.front, 'precondition: the sphere centre is in front of the camera').toBe(true);
    expect(sphere.inFrustum, `sphere at ${JSON.stringify(sphere)} is in view`).toBe(true);
  });
});

test('T7 control: with the default bounds the same set-up loses the mesh', async ({ browser }) => {
  const oracle = await oracleOf('runtime_a');
  await withPlayer(browser, 'Tesss', async ({ page }) => {
    const run = await slideDiff(page, oracle, true);
    expect(run.offscreen, 'the same precondition').toBe(true);
    expect(run.diff, 'default bounds cull the posed mesh').toBeLessThanOrEqual(0);
  });
});
