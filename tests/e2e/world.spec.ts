import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import type { Snapshot } from '../../apps/web/src/debug/snapshot';

// The first browser flows (plan 10). Everything waits on the debug API or on the DOM, never on a
// clock. The server and the client run the shortened timers of ./timers.ts, MAX_AWAKE=2.
//
// Position tolerance. The wire carries metres in 1/64 m steps (<= 1/128 m of rounding per axis,
// 0.011 m in the plane). A player at rest that another player sees has no interpolation error
// either: the remote blends onto its last snapshot. 0.05 m is four times that.
const TOLERANCE_M = 0.05;
// A character woken or taken over starts where the server last had it: one rounding step, and the
// own pose it is compared with is the predicted, unrounded one.
const RESUME_TOLERANCE_M = 0.02;
const POLL = { timeout: 25_000 };

type Win = { __stansworld?: { snapshot(): Snapshot } };
const read = (page: Page): Promise<Snapshot | null> =>
  page.evaluate(() => (window as unknown as Win).__stansworld?.snapshot() ?? null);
const stateOf = async (page: Page): Promise<string> => (await read(page))?.state ?? 'starting';
const untilState = (page: Page, kind: string) => expect.poll(() => stateOf(page), POLL).toBe(kind);
const distance = (a: { x: number; z: number }, b: { x: number; z: number }) =>
  Math.hypot(a.x - b.x, a.z - b.z);

async function own(page: Page): Promise<{ x: number; z: number; heading: number }> {
  const snap = await read(page);
  if (!snap?.own) throw new Error(`no own pose in state ${snap?.state}`);
  return snap.own;
}

// Counts as input (a mouse button) every 300 ms, so the server never idles this player.
const stayAwake = (page: Page) =>
  page.evaluate(() => {
    setInterval(() => window.dispatchEvent(new MouseEvent('mousedown')), 300);
  });

const row = (page: Page, name: string) =>
  page
    .locator('[data-character]')
    .filter({ has: page.locator('[data-role=name]', { hasText: new RegExp(`^${name}$`) }) });

async function newPlayer(browser: Browser, name: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/');
  await createCharacter(page, name);
  return { context, page };
}

async function createCharacter(page: Page, name: string) {
  await expect(page.locator('[data-role=roster]')).toBeAttached();
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'New character' }).click();
  await expect(row(page, name)).toBeVisible();
}

async function enter(page: Page, name: string, { idle = false } = {}) {
  await row(page, name).getByRole('button', { name: 'Enter world' }).click();
  await untilState(page, 'world');
  if (!idle) await stayAwake(page);
}

// Leaves through Back to title (SLEEP), so the next test starts without this player awake.
async function leave(page: Page) {
  if ((await stateOf(page)) === 'title') return;
  await page.getByRole('button', { name: 'Back to title' }).click();
  await untilState(page, 'title');
}

// The character is asleep on the server, whatever the client shows.
const untilAsleepOnServer = (context: BrowserContext, name: string) =>
  expect
    .poll(async () => {
      const res = await context.request.get('/api/me');
      const body = (await res.json()) as { characters: { name: string; state: string }[] };
      return body.characters.find((c) => c.name === name)?.state;
    }, POLL)
    .toBe('asleep');

const sleepers = async (page: Page) => (await read(page))?.sleepers ?? [];
const remotes = async (page: Page) => (await read(page))?.remotes ?? [];

// A page whose socket a test can cut, or feed a frame no server sends.
async function controllableSocket(page: Page) {
  let refuse = false;
  let drop: (() => void) | undefined;
  let inject: ((data: Buffer) => void) | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    if (refuse) {
      ws.close();
      return;
    }
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => ws.send(message));
    drop = () => {
      server.close();
      ws.close();
    };
    inject = (data) => ws.send(data);
  });
  return {
    cut: () => {
      refuse = true;
      drop?.();
    },
    allow: () => {
      refuse = false;
    },
    garbage: () => inject?.(Buffer.from([0xff, 0xff, 0xff])),
  };
}

test('create a named character and enter the world; the test hook is there in this build', async ({
  browser,
}) => {
  const { context, page } = await newPlayer(browser, 'Alice');
  try {
    await expect(row(page, 'Alice')).toHaveAttribute('data-status', 'asleep');
    await enter(page, 'Alice');
    await expect(page.locator('[data-screen=world]')).toBeVisible();
    const snap = (await read(page))!;
    expect(snap.slot).toBeGreaterThanOrEqual(0);
    expect(snap.own).not.toBeNull();
    expect(snap.counters.connects).toBe(1);
    await expect
      .poll(async () => (await read(page))!.counters.framesReceived, POLL)
      .toBeGreaterThan(0);
    await leave(page);
  } finally {
    await context.close();
  }
});

test('a refused name is explained and nothing is created', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto('/');
    await expect(page.locator('[data-role=roster]')).toBeAttached();
    await page.getByLabel('Name').fill('x');
    await page.getByRole('button', { name: 'New character' }).click();
    await expect(page.locator('[data-role=create-message]')).toHaveText(
      'A name has 2 to 16 characters.',
    );
    await expect(page.locator('[data-character]')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('two players see each other by name and position, and a key-driven move follows', async ({
  browser,
}) => {
  const a = await newPlayer(browser, 'Anna');
  const b = await newPlayer(browser, 'Boris');
  try {
    await enter(a.page, 'Anna');
    await enter(b.page, 'Boris');

    await expect
      .poll(async () => (await remotes(a.page)).map((r) => r.name), POLL)
      .toEqual(['Boris']);
    await expect
      .poll(async () => (await remotes(b.page)).map((r) => r.name), POLL)
      .toEqual(['Anna']);
    await expect
      .poll(async () => distance((await remotes(b.page))[0], await own(a.page)), POLL)
      .toBeLessThan(TOLERANCE_M);

    const start = await own(a.page);
    await a.page.keyboard.down('KeyD');
    await expect.poll(async () => (await own(a.page)).x - start.x, POLL).toBeGreaterThan(2);
    await a.page.keyboard.up('KeyD');

    const end = await own(a.page);
    expect(Math.abs(end.z - start.z)).toBeLessThan(TOLERANCE_M);
    expect(end.heading).toBe(64);
    await expect
      .poll(async () => distance((await remotes(b.page))[0], await own(a.page)), POLL)
      .toBeLessThan(TOLERANCE_M);
    expect((await remotes(b.page))[0].x).toBeGreaterThan(start.x + 2 - TOLERANCE_M);
    await expect.poll(async () => (await read(a.page))!.counters.rejects).toBe(0);
    await leave(a.page);
    await leave(b.page);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test('an idle player falls asleep where they stood, a key wakes them there, and Back to title leaves Asleep', async ({
  browser,
}) => {
  const a = await newPlayer(browser, 'Ada');
  const b = await newPlayer(browser, 'Bela');
  try {
    await enter(b.page, 'Bela');
    await enter(a.page, 'Ada', { idle: true });
    const before = await own(a.page);
    // Ada does nothing from here on: she gets no stayAwake.
    await untilState(a.page, 'asleep');
    await expect(a.page.locator('[data-role=overlay]')).toHaveText(
      'You fell asleep — press any key',
    );

    await expect
      .poll(async () => (await sleepers(b.page)).find((s) => s.name === 'Ada'), POLL)
      .toBeDefined();
    const seen = (await sleepers(b.page)).find((s) => s.name === 'Ada')!;
    expect(distance(seen, before)).toBeLessThan(RESUME_TOLERANCE_M);

    await a.page.keyboard.press('KeyQ');
    await untilState(a.page, 'world');
    expect(distance(await own(a.page), before)).toBeLessThan(RESUME_TOLERANCE_M);
    await expect
      .poll(async () => (await sleepers(b.page)).some((s) => s.name === 'Ada'), POLL)
      .toBe(false);
    // Idle again, and this time the way out is Back to title.
    await untilState(a.page, 'asleep');
    await a.page.getByRole('button', { name: 'Back to title' }).click();
    await untilState(a.page, 'title');
    await leave(b.page);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test('Back to title sleeps the character: Title, not Asleep, and the roster shows the countdown', async ({
  browser,
}) => {
  const { context, page } = await newPlayer(browser, 'Cleo');
  try {
    await enter(page, 'Cleo');
    await page.getByRole('button', { name: 'Back to title' }).click();
    await untilState(page, 'title');
    expect((await read(page))!.cause).toBe('back');
    await expect(page.locator('[data-screen=asleep]')).toHaveCount(0);
    await expect(row(page, 'Cleo')).toHaveAttribute('data-status', 'asleep');
    await expect(row(page, 'Cleo').locator('[data-role=removal]')).toHaveText(
      /^removed in (\d+ d|\d+ h|< 1 h)$/,
    );
  } finally {
    await context.close();
  }
});

test('a second page with the same cookie is Busy, and Back to title leaves it', async ({
  browser,
}) => {
  const { context, page } = await newPlayer(browser, 'Dana');
  try {
    await enter(page, 'Dana');
    const second = await context.newPage();
    await second.goto('/');
    await row(second, 'Dana').getByRole('button', { name: 'Enter world' }).click();
    await untilState(second, 'busy');
    await expect(second.locator('[data-role=overlay]')).toHaveText(
      'Already playing in another tab — press any key to retry',
    );
    await second.getByRole('button', { name: 'Back to title' }).click();
    await untilState(second, 'title');
    expect(await stateOf(page)).toBe('world');
    await leave(page);
  } finally {
    await context.close();
  }
});

test('a reload inside the grace takes the same character over at the same position', async ({
  browser,
}) => {
  const { context, page } = await newPlayer(browser, 'Edda');
  try {
    await enter(page, 'Edda');
    const before = await own(page);
    await page.reload();
    await expect(page.locator('[data-role=roster]')).toBeAttached();
    await expect(row(page, 'Edda')).toHaveAttribute('data-status', 'awake');
    await enter(page, 'Edda');
    expect(distance(await own(page), before)).toBeLessThan(RESUME_TOLERANCE_M);
    await leave(page);
  } finally {
    await context.close();
  }
});

test('a third player gets World is full, and a key enters once a place is free', async ({
  browser,
}) => {
  const a = await newPlayer(browser, 'Fay');
  const b = await newPlayer(browser, 'Gus');
  const c = await newPlayer(browser, 'Hal');
  try {
    await enter(a.page, 'Fay');
    await enter(b.page, 'Gus');
    await row(c.page, 'Hal').getByRole('button', { name: 'Enter world' }).click();
    await untilState(c.page, 'full');
    await expect(c.page.locator('[data-role=overlay]')).toHaveText(
      'World is full — press any key to retry',
    );
    await leave(b.page);
    await c.page.keyboard.press('KeyQ');
    await untilState(c.page, 'world');
    await leave(c.page);
    await leave(a.page);
  } finally {
    await a.context.close();
    await b.context.close();
    await c.context.close();
  }
});

test('Back to title leads to Title from Full, Disconnected and Outdated', async ({ browser }) => {
  const a = await newPlayer(browser, 'Ivo');
  const b = await newPlayer(browser, 'Jon');
  const c = await newPlayer(browser, 'Kim');
  const d = await newPlayer(browser, 'Lea');
  try {
    // Disconnected: the socket is cut and every new one refused.
    const cut = await controllableSocket(a.page);
    await a.page.goto('/');
    await enter(a.page, 'Ivo');
    cut.cut();
    await untilState(a.page, 'disconnected');
    await expect(a.page.locator('[data-role=overlay]')).toHaveText('Reconnecting…');
    await a.page.getByRole('button', { name: 'Back to title' }).click();
    await untilState(a.page, 'title');

    // Outdated: a frame no server sends is a protocol fault.
    const fault = await controllableSocket(d.page);
    await d.page.goto('/');
    await enter(d.page, 'Lea');
    fault.garbage();
    await untilState(d.page, 'outdated');
    await expect(d.page.getByRole('button', { name: 'Reload' })).toBeVisible();
    await d.page.getByRole('button', { name: 'Back to title' }).click();
    await untilState(d.page, 'title');

    // Both are awake on the server until their grace ends; the world holds two.
    await untilAsleepOnServer(a.context, 'Ivo');
    await untilAsleepOnServer(d.context, 'Lea');

    // Full.
    cut.allow();
    await enter(b.page, 'Jon');
    await enter(c.page, 'Kim');
    await row(a.page, 'Ivo').getByRole('button', { name: 'Enter world' }).click();
    await untilState(a.page, 'full');
    await a.page.getByRole('button', { name: 'Back to title' }).click();
    await untilState(a.page, 'title');
    await leave(b.page);
    await leave(c.page);
  } finally {
    await a.context.close();
    await b.context.close();
    await c.context.close();
    await d.context.close();
  }
});

test('the production build serves no test hook', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1:5402' });
  const page = await context.newPage();
  try {
    await page.goto('/');
    await expect(page.locator('#status')).toHaveText(/^Server online · protocol v\d+$/);
    await expect(page.locator('[data-role=roster]')).toBeAttached();
    expect(await page.evaluate(() => typeof (window as unknown as Win).__stansworld)).toBe(
      'undefined',
    );
    await createCharacter(page, 'Mia');
    await row(page, 'Mia').getByRole('button', { name: 'Enter world' }).click();
    await expect(page.locator('[data-screen=world]')).toBeVisible();
    await stayAwake(page);
    expect(await page.evaluate(() => typeof (window as unknown as Win).__stansworld)).toBe(
      'undefined',
    );
    await page.getByRole('button', { name: 'Back to title' }).click();
    await expect(page.locator('[data-screen=title]')).toBeVisible();
  } finally {
    await context.close();
  }
});
