import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { decodeServerFrame, encodeServerFrame } from '@stansworld/protocol';
import { createTestWorld, isWalkable, loadWorld } from '@stansworld/world';
import type { Snapshot } from '../../apps/web/src/debug/snapshot';
import { HEADING_TOLERANCE_STEPS, headingGapSteps, pickWalk, type Walk } from './pose';

// The fixture world the server runs, to pick where a player can walk.
const world = loadWorld(createTestWorld('a'));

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
const read = async (page: Page): Promise<Snapshot | null> => {
  try {
    return await page.evaluate(() => (window as unknown as Win).__stansworld?.snapshot() ?? null);
  } catch {
    // mid-navigation: the page is not there to ask
    return null;
  }
};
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
  const look = await createCharacter(page, name);
  return { context, page, look };
}

// Returns the look (base64url) the title posted with the new character.
async function createCharacter(page: Page, name: string): Promise<string> {
  await expect(page.locator('[data-role=roster]')).toBeAttached();
  await page.getByLabel('Name').fill(name);
  const posted = page.waitForRequest(
    (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/characters',
  );
  await page.getByRole('button', { name: 'New character' }).click();
  const look = (JSON.parse((await posted).postData() ?? '{}') as { appearance: string }).appearance;
  await expect(row(page, name)).toBeVisible();
  return look;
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

// The observer's view of the character called `name`, against the mover's own pose: both axes and
// the heading. Waits until the mover's pose (which stands still) has reached the observer.
async function expectSeenAsMoverIs(observer: Page, mover: Page, name: string) {
  const gap = async () => {
    const seen = (await remotes(observer)).find((r) => r.name === name);
    if (!seen) return Infinity;
    const mine = await own(mover);
    const gapSteps = headingGapSteps(seen.heading, mine.heading);
    if (gapSteps > HEADING_TOLERANCE_STEPS) return Infinity;
    return Math.max(Math.abs(seen.x - mine.x), Math.abs(seen.z - mine.z));
  };
  await expect.poll(gap, POLL).toBeLessThan(TOLERANCE_M);
}

const toHex = (code: string) => Buffer.from(code, 'base64url').toString('hex');

// A page whose WELCOME says another world pack on the connections `tamper` picks (1 is the first
// connection of the page, and the count goes on across reloads), as a server with a newer pack would.
async function staleWorldOn(page: Page, tamper: (connection: number) => boolean) {
  let connection = 0;
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const mine = ++connection;
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (!tamper(mine) || typeof message === 'string') {
        ws.send(message);
        return;
      }
      const messages = decodeServerFrame(new Uint8Array(message)).map((m) =>
        m.type === 'WELCOME' ? { ...m, worldHash: (m.worldHash ^ 1) >>> 0 } : m,
      );
      ws.send(Buffer.from(encodeServerFrame(messages)));
    });
  });
}

const storage = (page: Page, key: string) => page.evaluate((k) => sessionStorage.getItem(k), key);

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

test('two players see each other by name, profile and position, and key-driven moves follow on both axes', async ({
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
    await expectSeenAsMoverIs(b.page, a.page, 'Anna');
    await expectSeenAsMoverIs(a.page, b.page, 'Boris');

    // Each page's profile cache holds the other player's profile: name, revision 1 (as created)
    // and the look the title created it with.
    for (const [page, name, look] of [
      [a.page, 'Boris', b.look],
      [b.page, 'Anna', a.look],
    ] as const) {
      await expect
        .poll(async () => (await read(page))!.profiles.map((p) => p.name), POLL)
        .toContain(name);
      const profile = (await read(page))!.profiles.find((p) => p.name === name)!;
      expect(profile).toEqual({
        id: (await remotes(page))[0].id,
        revision: 1,
        name,
        appearance: toHex(look),
      });
    }

    // Each player walks 3 m along a direction the world allows from their own start (chosen from
    // the world, not from the id), and is seen by the other on both axes and in heading.
    const walkIn = async (mover: Page, observer: Page, name: string, not?: Walk) => {
      const start = await own(mover);
      const walk = pickWalk(start, (x, z) => isWalkable(world, x, z), not);
      await mover.keyboard.down(walk.key);
      await expect
        .poll(async () => {
          const now = await own(mover);
          return (now.x - start.x) * walk.dx + (now.z - start.z) * walk.dz;
        }, POLL)
        .toBeGreaterThan(2);
      await mover.keyboard.up(walk.key);
      const end = await own(mover);
      // the other axis did not move
      expect(Math.abs((end.x - start.x) * walk.dz + (end.z - start.z) * walk.dx)).toBeLessThan(
        TOLERANCE_M,
      );
      expect(end.heading).toBe(walk.heading);
      await expectSeenAsMoverIs(observer, mover, name);
      return walk;
    };
    const annaWalk = await walkIn(a.page, b.page, 'Anna');
    const borisWalk = await walkIn(b.page, a.page, 'Boris', annaWalk);
    expect(borisWalk.heading).not.toBe(annaWalk.heading);
    // Anna did not move while Boris did.
    await expectSeenAsMoverIs(b.page, a.page, 'Anna');

    await expect.poll(async () => (await read(a.page))!.counters.rejects).toBe(0);
    await expect.poll(async () => (await read(b.page))!.counters.rejects).toBe(0);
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
    // Asleep a few seconds: the whole 7 day TTL minus seconds is 6 d (ui.test.ts pins the row
    // "the 7 day TTL minus 5 s has 6 d left"), and /api/me is the data behind it.
    const me = (await (await context.request.get('/api/me')).json()) as {
      serverTimeMs: number;
      characters: { name: string; expiresAt: number | null }[];
    };
    const cleo = me.characters.find((c) => c.name === 'Cleo')!;
    expect(cleo.expiresAt! - me.serverTimeMs).toBeGreaterThan(6 * 24 * 3_600_000);
    await expect(row(page, 'Cleo').locator('[data-role=removal]')).toHaveText('removed in 6 d');
  } finally {
    await context.close();
  }
});

test('a second page with the same cookie is Busy; a key retries even with Back to title focused, Enter on it leaves', async ({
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
    const back = second.getByRole('button', { name: 'Back to title' });
    await back.focus();
    await expect(back).toBeFocused();
    // Enter on the focused button is the button's own: it leaves, it does not retry.
    await second.keyboard.press('Enter');
    await untilState(second, 'title');
    expect(await stateOf(page)).toBe('world');

    // Busy again; the first page leaves; an ordinary key retries although the button has the focus.
    await row(second, 'Dana').getByRole('button', { name: 'Enter world' }).click();
    await untilState(second, 'busy');
    await leave(page);
    await untilAsleepOnServer(context, 'Dana');
    await back.focus();
    await expect(back).toBeFocused();
    await second.keyboard.press('KeyW');
    await untilState(second, 'world');
    await leave(second);
  } finally {
    await context.close();
  }
});

test('Escape leads to Title from the world (asleep on the server), Asleep and Busy, and changes nothing on Title', async ({
  browser,
}) => {
  const { context, page } = await newPlayer(browser, 'Esme');
  try {
    await enter(page, 'Esme');
    const second = await context.newPage();
    await second.goto('/');

    // Busy: the same character is in the world on the first page.
    await row(second, 'Esme').getByRole('button', { name: 'Enter world' }).click();
    await untilState(second, 'busy');
    await second.keyboard.press('Escape');
    await untilState(second, 'title');
    expect(await stateOf(page)).toBe('world');

    // The world: Back to title, so the character sleeps on the server.
    await page.keyboard.press('Escape');
    await untilState(page, 'title');
    expect((await read(page))!.cause).toBe('back');
    await untilAsleepOnServer(context, 'Esme');

    // Asleep (the server idled the second page's player, who gets no input).
    await row(second, 'Esme').getByRole('button', { name: 'Enter world' }).click();
    await untilState(second, 'world');
    await untilState(second, 'asleep');
    await second.keyboard.press('Escape');
    await untilState(second, 'title');

    // Title: nothing happens.
    const before = await read(second);
    await second.keyboard.press('Escape');
    expect(await read(second)).toEqual(before);
    await expect(second.locator('[data-screen=title]')).toBeVisible();
  } finally {
    await context.close();
  }
});

test('a character created while another is in the world is on the roster after Back to title, with no reload', async ({
  browser,
}) => {
  const { context, page, look } = await newPlayer(browser, 'Fern');
  try {
    let loads = 0;
    page.on('load', () => loads++);
    await enter(page, 'Fern');
    const created = await context.request.post('/api/characters', {
      headers: { origin: 'http://127.0.0.1:5401' },
      data: { name: 'Fenna', appearance: look },
    });
    expect(created.ok()).toBe(true);
    await page.getByRole('button', { name: 'Back to title' }).click();
    await untilState(page, 'title');
    await expect(row(page, 'Fenna')).toBeVisible();
    await expect(row(page, 'Fern')).toBeVisible();
    expect(loads).toBe(0);
  } finally {
    await context.close();
  }
});

test('a reload inside the grace takes the live character over, where it walked to and not where it was saved', async ({
  browser,
}) => {
  const a = await newPlayer(browser, 'Edda');
  const b = await newPlayer(browser, 'Emil');
  try {
    await enter(a.page, 'Edda');
    await enter(b.page, 'Emil');
    const spawn = await own(a.page);
    await a.page.keyboard.down('KeyD');
    await expect.poll(async () => (await own(a.page)).x - spawn.x, POLL).toBeGreaterThan(2);
    await a.page.keyboard.up('KeyD');
    // Emil sees her at rest where she stands: the server has the position. The reload follows at
    // once, well inside the server's 5 s checkpoint, so the saved row is still the spawn.
    await expectSeenAsMoverIs(b.page, a.page, 'Edda');
    const before = await own(a.page);
    expect(distance(before, spawn)).toBeGreaterThan(2);

    await a.page.reload();
    await expect(a.page.locator('[data-role=roster]')).toBeAttached();
    await expect(row(a.page, 'Edda')).toHaveAttribute('data-status', 'awake');
    await enter(a.page, 'Edda');
    const after = await own(a.page);
    expect(distance(after, before)).toBeLessThan(RESUME_TOLERANCE_M);
    expect(distance(after, spawn)).toBeGreaterThan(2);
    await leave(a.page);
    await leave(b.page);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test('a world-pack mismatch reloads once and the player is back in the world with no click, on the same character', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    let loads = 0;
    page.on('load', () => loads++);
    await staleWorldOn(page, (connection) => connection === 1);
    await page.goto('/');
    await createCharacter(page, 'Gwen');
    await row(page, 'Gwen').getByRole('button', { name: 'Enter world' }).click();
    // The only click: the first WELCOME names another pack, the page reloads and enters again.
    await untilState(page, 'world');
    expect(loads).toBe(2);
    expect(await storage(page, 'stansworld.reloaded')).toBeNull();
    expect(await storage(page, 'stansworld.resume')).toBeNull();
    const me = (await (await context.request.get('/api/me')).json()) as {
      characters: { name: string; state: string }[];
    };
    expect(me.characters.map((c) => [c.name, c.state])).toEqual([['Gwen', 'awake']]);
    await stayAwake(page);

    // The id was used up: a plain reload boots at Title and enters nothing.
    await page.reload();
    expect(await storage(page, 'stansworld.resume')).toBeNull();
    await expect(row(page, 'Gwen')).toHaveAttribute('data-status', 'awake');
    expect(await stateOf(page)).toBe('title');
    await enter(page, 'Gwen');
    await leave(page);
  } finally {
    await context.close();
  }
});

test('a pack that is still another one after the reload is Outdated (world), never a reload loop', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    let loads = 0;
    page.on('load', () => loads++);
    await staleWorldOn(page, () => true);
    await page.goto('/');
    await createCharacter(page, 'Hugo');
    await row(page, 'Hugo').getByRole('button', { name: 'Enter world' }).click();
    await untilState(page, 'outdated');
    expect((await read(page))!.cause).toBe('world');
    expect(loads).toBe(2);
    await page.getByRole('button', { name: 'Back to title' }).click();
    await untilState(page, 'title');
    await untilAsleepOnServer(context, 'Hugo');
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
