import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { decodeClientFrame, decodeServerFrame, encodeServerFrame } from '@stansworld/protocol';
import { createTestWorld, groundY, isWalkable, loadWorld } from '@stansworld/world';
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
  let last = 'nothing read yet';
  const gap = async () => {
    const seen = (await remotes(observer)).find((r) => r.name === name);
    if (!seen) {
      last = `${name} is not among the observer's remotes`;
      return Infinity;
    }
    const mine = await own(mover);
    const gapSteps = headingGapSteps(seen.heading, mine.heading);
    const dx = Math.abs(seen.x - mine.x);
    const dz = Math.abs(seen.z - mine.z);
    last = `seen (${seen.x.toFixed(3)}, ${seen.z.toFixed(3)}, heading ${seen.heading}) own (${mine.x.toFixed(3)}, ${mine.z.toFixed(3)}, heading ${mine.heading}): gap ${dx.toFixed(3)} m in x, ${dz.toFixed(3)} m in z, ${gapSteps} heading steps`;
    if (gapSteps > HEADING_TOLERANCE_STEPS) return Infinity;
    return Math.max(dx, dz);
  };
  try {
    await expect.poll(gap, POLL).toBeLessThan(TOLERANCE_M);
  } catch (error) {
    throw new Error(`${(error as Error).message}\nlast reading: ${last}`, { cause: error });
  }
}

// What crossed the sockets of a page, as short lines, for the failure message of a test that races
// the server: every open and close, and the server's WELCOME and BYE with what they carry.
function wireLog(page: Page): string[] {
  const lines: string[] = [];
  const t0 = Date.now();
  const at = () => `+${Date.now() - t0}ms`;
  page.on('websocket', (ws) => {
    lines.push(`${at()} socket open`);
    ws.on('close', () => lines.push(`${at()} socket close`));
    ws.on('framesent', (frame) => {
      if (typeof frame.payload === 'string') return;
      try {
        for (const m of decodeClientFrame(new Uint8Array(frame.payload)))
          if (m.type === 'HELLO') lines.push(`${at()} sent HELLO character ${m.characterId}`);
      } catch {
        lines.push(`${at()} sent a frame that does not decode`);
      }
    });
    ws.on('framereceived', (frame) => {
      if (typeof frame.payload === 'string') return;
      try {
        for (const m of decodeServerFrame(new Uint8Array(frame.payload))) {
          if (m.type === 'WELCOME' || m.type === 'BYE')
            lines.push(`${at()} got ${JSON.stringify(m)}`);
        }
      } catch {
        lines.push(`${at()} got a frame that does not decode`);
      }
    });
  });
  return lines;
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
  const wire = wireLog(a.page);
  const saved = async () => {
    const me = (await (await a.context.request.get('/api/me')).json()) as {
      characters: { name: string; state: string }[];
    };
    return JSON.stringify(me.characters.find((c) => c.name === 'Edda'));
  };
  try {
    await enter(a.page, 'Edda');
    await enter(b.page, 'Emil');
    const spawn = await own(a.page);
    const walk = pickWalk(spawn, (x, z) => isWalkable(world, x, z));
    await a.page.keyboard.down(walk.key);
    let walked = 'nothing read yet';
    try {
      await expect
        .poll(async () => {
          const now = await own(a.page);
          walked = `own (${now.x.toFixed(3)}, ${now.z.toFixed(3)}) from spawn (${spawn.x.toFixed(3)}, ${spawn.z.toFixed(3)}) walking ${walk.key}`;
          return distance(now, spawn);
        }, POLL)
        .toBeGreaterThan(2);
    } catch (error) {
      throw new Error(
        `${(error as Error).message}\nlast reading: ${walked}\nwire: ${wire.join(' | ')}`,
        { cause: error },
      );
    }
    await a.page.keyboard.up(walk.key);
    // Emil sees her at rest where she stands: the server has the position. The reload follows at
    // once, well inside the server's 5 s checkpoint, so the saved row is still the spawn.
    await expectSeenAsMoverIs(b.page, a.page, 'Edda');
    const before = await own(a.page);
    expect(distance(before, spawn), 'she walked away from the spawn').toBeGreaterThan(2);

    await a.page.reload();
    await expect(a.page.locator('[data-role=roster]')).toBeAttached();
    await expect(row(a.page, 'Edda')).toHaveAttribute('data-status', 'awake');
    await enter(a.page, 'Edda');
    const after = await own(a.page);
    const where = async () =>
      `before (${before.x.toFixed(3)}, ${before.z.toFixed(3)}), after (${after.x.toFixed(3)}, ${after.z.toFixed(3)}), spawn (${spawn.x.toFixed(3)}, ${spawn.z.toFixed(3)}), the character's row ${await saved()}\nwire: ${wire.join(' | ')}`;
    expect(
      distance(after, before),
      `taken over where she walked to: ${await where()}`,
    ).toBeLessThan(RESUME_TOLERANCE_M);
    expect(distance(after, spawn), `not back at the save: ${await where()}`).toBeGreaterThan(2);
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

// The scene (M2b-1c). Every check reads what the renderer has: the drawing buffer (pixelAt), the
// uploaded instance matrices (bodies), the renderer's own counters, and the plate elements in the DOM.
type Rgba = [number, number, number, number];
type Counters3 = {
  drawCalls: number;
  triangles: number;
  chunksDrawn: number;
  characters: number;
  sleepers: number;
  ownLying: boolean;
  platesShown: number;
  framesRendered: number;
  drawCallsTotal: number;
  camera: { yaw: number; pitch: number; distance: number; x: number; y: number; z: number };
};
type Body = { mesh: string; x: number; y: number; z: number; upY: number };
type RenderWin = {
  __stansworld: {
    render: {
      counters(): Counters3 | undefined;
      setCameraYaw(rad: number): void;
      project(x: number, y: number, z: number): { x: number; y: number; front: boolean };
      pixelAt(x: number, y: number): Rgba | null;
      bodies(): Body[];
    };
  };
};
const counters3 = (page: Page) =>
  page.evaluate(() => (window as unknown as RenderWin).__stansworld.render.counters());
const bodies = (page: Page) =>
  page.evaluate(() => (window as unknown as RenderWin).__stansworld.render.bodies());
const pixelAt = (page: Page, x: number, y: number) =>
  page.evaluate(
    ([px, py]) => (window as unknown as RenderWin).__stansworld.render.pixelAt(px, py),
    [x, y],
  );
const project = (page: Page, x: number, y: number, z: number) =>
  page.evaluate(
    ([px, py, pz]) => (window as unknown as RenderWin).__stansworld.render.project(px, py, pz),
    [x, y, z],
  );
// The scene chunk loads lazily, so on a slow runner the first frames have no counters yet: the
// yaw is applied, and awaited, only once the scene exists.
async function setYaw(page: Page, rad: number) {
  await expect
    .poll(async () => {
      if (!(await counters3(page))) return 'the scene is not created yet';
      await page.evaluate(
        (r) => (window as unknown as RenderWin).__stansworld.render.setCameraYaw(r),
        rad,
      );
      return Math.abs(((await counters3(page))?.camera.yaw ?? NaN) - rad) < 1e-5
        ? 'set'
        : 'the camera yaw has not reached the value yet';
    }, POLL)
    .toBe('set');
}
const colourGap = (a: Rgba, b: Rgba) =>
  Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);

// What the page's GPU calls and canvas writes were, seen from outside the scene: an init script
// wraps the draw and clear calls of every WebGL context and the size setters of the scene canvas,
// so a check never trusts the scene's own counters for "nothing is drawn".
type GlSeen = {
  draws: number;
  clears: number;
  contexts: number;
  sizeWrites: number;
  frames: number;
};
type SeenWin = { __glSeen: GlSeen };
const OBSERVER = () => {
  const seen = { draws: 0, clears: 0, contexts: 0, sizeWrites: 0, frames: 0 };
  (window as unknown as SeenWin).__glSeen = seen;
  const contexts = [window.WebGL2RenderingContext, window.WebGLRenderingContext];
  for (const Context of contexts) {
    const proto = Context.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of [
      'drawElements',
      'drawArrays',
      'drawElementsInstanced',
      'drawArraysInstanced',
      'drawRangeElements',
    ]) {
      const original = proto[name];
      if (!original) continue;
      proto[name] = function (this: unknown, ...args: unknown[]) {
        seen.draws++;
        return original.apply(this, args);
      };
    }
    const clear = proto.clear;
    proto.clear = function (this: unknown, ...args: unknown[]) {
      seen.clears++;
      return clear.apply(this, args);
    };
  }
  const getContext = HTMLCanvasElement.prototype.getContext as (
    this: HTMLCanvasElement,
    ...a: unknown[]
  ) => unknown;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
    if (/webgl/.test(String(args[0]))) seen.contexts++;
    return getContext.apply(this, args);
  } as typeof HTMLCanvasElement.prototype.getContext;
  for (const property of ['width', 'height'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, property)!;
    Object.defineProperty(HTMLCanvasElement.prototype, property, {
      ...descriptor,
      set(this: HTMLCanvasElement, value: number) {
        if (this.id === 'scene') seen.sizeWrites++;
        descriptor.set!.call(this, value);
      },
    });
  }
  const tick = () => {
    seen.frames++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};
const glSeen = (page: Page) =>
  page.evaluate(() => ({ ...(window as unknown as SeenWin).__glSeen }));
// Waits for `n` display frames of the page, so "nothing changed" is read after time has passed.
const displayFrames = (page: Page, n: number) =>
  page.evaluate(
    (count) =>
      new Promise<void>((done) => {
        const start = (window as unknown as SeenWin).__glSeen.frames;
        const check = () =>
          (window as unknown as SeenWin).__glSeen.frames - start >= count
            ? done()
            : requestAnimationFrame(check);
        requestAnimationFrame(check);
      }),
    n,
  );
async function newObservedPlayer(
  browser: Browser,
  name: string,
  before?: (page: Page) => Promise<void>,
) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(OBSERVER);
  await before?.(page);
  await page.goto('/');
  await createCharacter(page, name);
  return { context, page };
}
const SKY: Rgba = [0x9c, 0xc9, 0xe8, 255];
const ground = (x: number, z: number) => groundY(world, x, z);

// The body of `o` as the drawing buffer has it: its centre differs from the sky and from the terrain
// pixel beside it on both sides, at a distance of one body height on the screen.
async function expectBodyPixels(page: Page, o: { x: number; z: number }) {
  const { width } = page.viewportSize()!;
  await expect
    .poll(async () => {
      const mid = await project(page, o.x, ground(o.x, o.z) + 0.6, o.z);
      const top = await project(page, o.x, ground(o.x, o.z) + 1.2, o.z);
      const foot = await project(page, o.x, ground(o.x, o.z), o.z);
      const reach = Math.abs(foot.y - top.y);
      const inside = (x: number) => Math.min(width - 1, Math.max(0, x));
      const centre = await pixelAt(page, mid.x, mid.y);
      const left = await pixelAt(page, inside(mid.x - reach), mid.y);
      const right = await pixelAt(page, inside(mid.x + reach), mid.y);
      if (!centre || !left || !right) return 'no pixel read';
      const text = `centre ${centre}, ${reach.toFixed(0)} px left ${left}, right ${right}, sky ${SKY}`;
      if (colourGap(centre, SKY) <= 60) return `the centre is sky: ${text}`;
      if (colourGap(centre, left) <= 40) return `the centre matches the left side: ${text}`;
      if (colourGap(centre, right) <= 40) return `the centre matches the right side: ${text}`;
      return 'body';
    }, POLL)
    .toBe('body');
}

// Turns the camera to face `at` (the controls have no aim-at, a test only needs the yaw).
async function faceTowards(page: Page, at: { x: number; z: number }) {
  const me = await own(page);
  await setYaw(page, Math.atan2(at.x - me.x, at.z - me.z));
}

// Holds `key` (with Shift) until the own position satisfies `done`, then lets go.
async function holdUntil(
  page: Page,
  key: string,
  done: (p: { x: number; z: number }) => boolean,
  what: string,
  run = true,
) {
  if (run) await page.keyboard.down('ShiftLeft');
  await page.keyboard.down(key);
  try {
    await expect
      .poll(
        async () =>
          done(await own(page))
            ? 'arrived'
            : `not yet: ${JSON.stringify(await own(page))} (${what})`,
        {
          timeout: 50_000,
        },
      )
      .toBe('arrived');
  } finally {
    await page.keyboard.up(key);
    if (run) await page.keyboard.up('ShiftLeft');
  }
}

test('the scene draws: sky above, terrain below, the own body where the server has it, no GL errors', async ({
  browser,
}) => {
  const { context, page } = await newPlayer(browser, 'Vera');
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || (/three|webgl/i.test(m.text()) && m.type() !== 'warning')) {
      errors.push(m.text());
    }
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  try {
    await expect(page.locator('#scene')).toBeHidden();
    await enter(page, 'Vera');
    await expect(page.locator('#scene')).toBeVisible();
    await expect(page.locator('body')).toHaveAttribute('data-scene', 'on');
    await expect
      .poll(async () => {
        const c = await counters3(page);
        const standing = (await bodies(page)).filter((b) => b.mesh === 'standing');
        return c && c.drawCalls > 0 && c.triangles > 0 && standing.length === 1
          ? 'drawn'
          : `counters ${JSON.stringify(c)}, standing bodies ${standing.length}`;
      }, POLL)
      .toBe('drawn');

    const { height, width } = page.viewportSize()!;
    const top = await pixelAt(page, width / 2, 3);
    const bottom = await pixelAt(page, width / 2, height - 5);
    expect(top).not.toBeNull();
    expect(colourGap(top!, SKY)).toBeLessThan(4);
    expect(bottom).not.toBeNull();
    // the terrain is green: more green than red or blue, and not the sky
    expect(bottom![1]).toBeGreaterThan(bottom![0]);
    expect(bottom![1]).toBeGreaterThan(bottom![2]);
    expect(colourGap(bottom!, SKY)).toBeGreaterThan(60);

    // The body the renderer uploaded is the own body, standing, on the ground the server walks on.
    const me = await own(page);
    const uploaded = (await bodies(page)).filter((b) => b.mesh === 'standing');
    expect(uploaded).toHaveLength(1);
    expect(Math.hypot(uploaded[0].x - me.x, uploaded[0].z - me.z)).toBeLessThan(TOLERANCE_M);
    expect(uploaded[0].upY).toBeGreaterThan(0.99);
    expect(Math.abs(uploaded[0].y - (ground(me.x, me.z) + 0.6))).toBeLessThan(0.02);
    const c = (await counters3(page))!;
    expect(c.camera.y).toBeGreaterThan(ground(c.camera.x, c.camera.z) + 0.3 - 1e-3);
    expect(errors).toEqual([]);
    await leave(page);
  } finally {
    await context.close();
  }
});

test('another player is drawn as a body with a nameplate above it, at the projected point', async ({
  browser,
}) => {
  const a = await newPlayer(browser, 'Lena');
  const b = await newPlayer(browser, 'Otto');
  try {
    await enter(a.page, 'Lena');
    await enter(b.page, 'Otto');
    await expect
      .poll(async () => (await remotes(a.page)).map((r) => r.name), POLL)
      .toEqual(['Otto']);
    const otto = () => remotes(a.page).then((r) => r[0]);
    // Face him, and wait until he is on screen in front of the camera.
    await expect
      .poll(async () => {
        const o = await otto();
        await faceTowards(a.page, o);
        const at = await project(a.page, o.x, ground(o.x, o.z) + 0.6, o.z);
        const { width, height } = a.page.viewportSize()!;
        return at.front && at.x > 0 && at.x < width && at.y > 0 && at.y < height
          ? 'visible'
          : `projected at ${JSON.stringify(at)}`;
      }, POLL)
      .toBe('visible');
    const o = await otto();

    // the plate: one for him, reading his name, its anchor (bottom centre) at the projected point
    const plate = a.page.locator(`[data-plate=awake][data-id="${o.id}"]`);
    await expect(plate).toBeVisible();
    await expect(plate).toHaveText('Otto');
    await expect
      .poll(async () => {
        const box = await plate.boundingBox();
        const at = await project(a.page, o.x, ground(o.x, o.z) + 1.55, o.z);
        if (!box) return 'no box';
        const dx = box.x + box.width / 2 - at.x;
        const dy = box.y + box.height - at.y;
        return Math.hypot(dx, dy) < 2
          ? 'anchored'
          : `plate is off by (${dx.toFixed(1)}, ${dy.toFixed(1)}) px`;
      }, POLL)
      .toBe('anchored');

    // the body, in both directions: the drawing buffer at his projected centre is a body colour, and
    // the buffer one body-height to each side of it is not (the body is drawn there and only there)
    await expectBodyPixels(a.page, o);
    const drawn = (await bodies(a.page)).filter((x) => x.mesh === 'standing');
    expect(drawn.some((d) => Math.hypot(d.x - o.x, d.z - o.z) < TOLERANCE_M)).toBe(true);

    // and the other way round: Otto sees Lena the same way
    const lena = async () => (await remotes(b.page))[0];
    await expect
      .poll(async () => {
        const l = await lena();
        if (!l) return 'Otto has no remote yet';
        await faceTowards(b.page, l);
        const at = await project(b.page, l.x, ground(l.x, l.z) + 0.6, l.z);
        const { width, height } = b.page.viewportSize()!;
        return at.front && at.x > 0 && at.x < width && at.y > 0 && at.y < height
          ? 'visible'
          : `Lena projected at ${JSON.stringify(at)}`;
      }, POLL)
      .toBe('visible');
    await expectBodyPixels(b.page, await lena());
    const plateLena = b.page.locator(`[data-plate=awake][data-id="${(await lena()).id}"]`);
    await expect(plateLena).toHaveText('Lena');
    await expect(plate).toHaveCSS('opacity', '1');
    await leave(a.page);
    await leave(b.page);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test('a sleeper lies on the ground with a SLEEPING plate, and the sleeper sees themselves lying', async ({
  browser,
}) => {
  const a = await newPlayer(browser, 'Ines');
  const b = await newPlayer(browser, 'Juno');
  try {
    await enter(b.page, 'Juno');
    await enter(a.page, 'Ines', { idle: true });
    const where = await own(a.page);
    await untilState(a.page, 'asleep');

    // Ines, asleep: her own body is the lying one, and the counters say so
    await expect
      .poll(async () => {
        // Sleepers of earlier tests lie on the ground too: pick the body at her spot.
        const lying = (await bodies(a.page)).filter(
          (x) => x.mesh === 'lying' && Math.hypot(x.x - where.x, x.z - where.z) < TOLERANCE_M,
        );
        const c = await counters3(a.page);
        return lying.length === 1 && c?.ownLying && Math.abs(lying[0].upY) < 0.01
          ? 'lying'
          : `lying ${JSON.stringify(lying)}, counters ownLying ${c?.ownLying}`;
      }, POLL)
      .toBe('lying');

    // Juno sees her lying, at the ground, with the plate
    const sleeper = () => sleepers(b.page).then((s) => s.find((x) => x.name === 'Ines'));
    await expect.poll(async () => (await sleeper()) !== undefined, POLL).toBe(true);
    const s = (await sleeper())!;
    expect(distance(s, where)).toBeLessThan(RESUME_TOLERANCE_M);
    await expect
      .poll(async () => {
        await faceTowards(b.page, s);
        const lying = (await bodies(b.page)).filter(
          (x) => x.mesh === 'lying' && Math.hypot(x.x - s.x, x.z - s.z) < TOLERANCE_M,
        );
        if (lying.length !== 1) return `lying bodies: ${JSON.stringify(lying)}`;
        const l = lying[0];
        if (Math.abs(l.upY) > 0.01) return `not lying flat: upY ${l.upY}`;
        if (Math.abs(l.y - (ground(s.x, s.z) + 0.3)) > 0.02) return `lying at y ${l.y}`;
        return Math.hypot(l.x - s.x, l.z - s.z) < TOLERANCE_M ? 'lying' : `lying at ${l.x},${l.z}`;
      }, POLL)
      .toBe('lying');
    const plate = b.page.locator(`[data-plate=sleeper][data-id="${s.id}"]`);
    await expect(plate).toBeVisible();
    await expect(plate).toHaveText('Ines\nSLEEPING · zzz');
    await expect(plate).toHaveCSS('opacity', '0.75');
    await expect
      .poll(async () => (await bodies(b.page)).filter((x) => x.mesh === 'standing').length, POLL)
      .toBe(1);

    await leave(a.page);
    await leave(b.page);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

test('the scene is right-handed for the player: +x is screen-right, D raises x, and the camera turns W', async ({
  browser,
}) => {
  const { context, page } = await newPlayer(browser, 'Hana');
  try {
    await enter(page, 'Hana');
    const start = await own(page);
    // a point 30 m ahead of the camera at yaw 0, on the ground
    const ahead = { x: start.x, z: start.z + 30 };
    const screenX = async () => (await project(page, ahead.x, ground(ahead.x, ahead.z), ahead.z)).x;
    await expect
      .poll(async () => (await counters3(page))?.framesRendered ?? 0, POLL)
      .toBeGreaterThan(2);
    const before = await screenX();
    // Two readings of the renderer's projection at yaw 0: the point 10 m to +x of the one ahead
    // is to the right of it on the screen.
    const rightOf = await project(page, ahead.x + 10, ground(ahead.x + 10, ahead.z), ahead.z);
    expect(rightOf.x).toBeGreaterThan(before + 5);

    // the key that moves along x at yaw 0 and is walkable (chosen from the world)
    const east =
      isWalkable(world, start.x + 3, start.z) && isWalkable(world, start.x + 1.5, start.z);
    const key = east ? 'KeyD' : 'KeyA';
    const sign = east ? 1 : -1;
    await page.keyboard.down(key);
    await expect.poll(async () => ((await own(page)).x - start.x) * sign, POLL).toBeGreaterThan(2);
    await page.keyboard.up(key);
    const moved = await own(page);
    expect(Math.sign(moved.x - start.x)).toBe(sign);
    await expect
      .poll(async () => {
        const after = await screenX();
        // moving to the player's right (+x) moves a fixed point left on the screen
        return (after - before) * sign < -3 ? 'moved' : `screen x went from ${before} to ${after}`;
      }, POLL)
      .toBe('moved');

    // camera turned a quarter turn: W now goes along +x (or -x for the other quarter)
    await setYaw(page, (sign * Math.PI) / 2);
    await expect
      .poll(async () => (await counters3(page))!.camera.yaw, POLL)
      .toBeCloseTo((sign * Math.PI) / 2, 5);
    const here = await own(page);
    const room = isWalkable(world, here.x + sign * 3, here.z);
    await page.keyboard.down('KeyW');
    await expect
      .poll(async () => ((await own(page)).x - here.x) * sign, POLL)
      .toBeGreaterThan(room ? 2 : 0.3);
    await page.keyboard.up('KeyW');
    await leave(page);
  } finally {
    await context.close();
  }
});

test('the camera stays above the ground at the shore and pulls in at the wall', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const { context, page } = await newPlayer(browser, 'Wade');
  try {
    await enter(page, 'Wade');
    const lowest = async () => {
      const c = (await counters3(page))!;
      return c.camera.y - ground(c.camera.x, c.camera.z);
    };
    // Out of the capsule's way, east towards the wall, with the camera behind on the east side
    // (yaw -90°: W goes -x, S goes +x): the camera reaches the wall first.
    await setYaw(page, -Math.PI / 2);
    await expect
      .poll(async () => (await counters3(page))!.camera.yaw, POLL)
      .toBeCloseTo(-Math.PI / 2, 5);
    await holdUntil(page, 'KeyS', (p) => p.x > 185, 'towards the wall', true);
    await holdUntil(page, 'KeyS', (p) => p.x > 197, 'to the wall', false);
    await expect
      .poll(async () => {
        const c = (await counters3(page))!;
        const me = await own(page);
        // Short of the wall the camera stops 0.25 m in front of its face; within 1.25 m of it the
        // camera keeps the 1 m minimum, which can be inside the wall.
        const limit = Math.max(200, me.x + 1) + 0.02;
        if (c.camera.distance >= 4)
          return `camera still ${c.camera.distance.toFixed(2)} m from the target`;
        if (c.camera.x > limit)
          return `camera at x ${c.camera.x.toFixed(2)} is beyond ${limit.toFixed(2)} (wall at 200, player at ${me.x.toFixed(2)})`;
        return 'pulled in';
      }, POLL)
      .toBe('pulled in');
    expect(await lowest()).toBeGreaterThan(0.3 - 1e-3);

    // Back west, then north to the water: the camera trails behind, over the ramp into the lake.
    await setYaw(page, 0);
    await expect.poll(async () => (await counters3(page))!.camera.yaw, POLL).toBeCloseTo(0, 5);
    await holdUntil(page, 'KeyA', (p) => p.x < 120, 'west of the wall');
    await holdUntil(page, 'KeyW', (p) => p.z > 484, 'to the shore');
    let least = Infinity;
    for (let i = 0; i < 20; i++) least = Math.min(least, await lowest());
    expect(least).toBeGreaterThan(0.3 - 1e-3);
    await leave(page);
  } finally {
    await context.close();
  }
});

test('Back to title hides the canvas: the GPU sees no draw and the canvas is not resized', async ({
  browser,
}) => {
  const { context, page } = await newObservedPlayer(browser, 'Rita');
  try {
    await enter(page, 'Rita');
    await expect.poll(async () => (await glSeen(page)).draws, POLL).toBeGreaterThan(0);
    await leave(page);
    await expect(page.locator('#scene')).toBeHidden();
    await expect(page.locator('body')).toHaveAttribute('data-scene', 'off');
    await expect(page.locator('#plates')).toBeHidden();
    // let a frame that was already under way finish, then watch
    await displayFrames(page, 3);
    const stopped = await glSeen(page);
    await displayFrames(page, 10);
    // a window resize while Title is up must not touch the canvas either
    await page.setViewportSize({ width: 900, height: 600 });
    await displayFrames(page, 10);
    const later = await glSeen(page);
    const said = (s: GlSeen) =>
      `draws ${s.draws}, clears ${s.clears}, canvas size writes ${s.sizeWrites}`;
    expect(
      said(later),
      'the GPU calls and canvas writes after ten display frames and a resize',
    ).toBe(said(stopped));

    // Back in the world the scene draws again, at the size of the new window.
    await enter(page, 'Rita');
    await expect
      .poll(async () => (await glSeen(page)).draws - later.draws, POLL)
      .toBeGreaterThan(0);
    await expect
      .poll(async () => {
        const size = await page.locator('#scene').evaluate((c: HTMLCanvasElement) => ({
          width: c.width,
          cssWidth: c.clientWidth,
          ratio: window.devicePixelRatio,
        }));
        return Math.abs(size.width - size.cssWidth * Math.min(size.ratio, 2)) <= 1
          ? 'sized'
          : `canvas ${size.width} px for ${size.cssWidth} css px`;
      }, POLL)
      .toBe('sized');
    await leave(page);
  } finally {
    await context.close();
  }
});

test('the scene counters match the draw calls the GPU received in one frame', async ({
  browser,
}) => {
  const { context, page } = await newObservedPlayer(browser, 'Cleo');
  try {
    await enter(page, 'Cleo');
    await expect
      .poll(async () => (await counters3(page))?.framesRendered ?? 0, POLL)
      .toBeGreaterThan(5);
    // Sample in one synchronous turn the draw calls seen and the frames the scene rendered, twice,
    // 20 display frames apart: in a steady view each frame draws the same number of calls.
    const read = () =>
      page.evaluate(() => {
        const w = window as unknown as RenderWin & SeenWin;
        return {
          draws: w.__glSeen.draws,
          rendered: w.__stansworld.render.counters()!.framesRendered,
          reported: w.__stansworld.render.counters()!.drawCalls,
        };
      });
    await expect
      .poll(async () => {
        const first = await read();
        await displayFrames(page, 20);
        const second = await read();
        const frames = second.rendered - first.rendered;
        const perFrame = (second.draws - first.draws) / frames;
        return perFrame === second.reported
          ? 'equal'
          : `the GPU got ${second.draws - first.draws} draws over ${frames} frames (${perFrame} each), the scene reports ${second.reported}`;
      }, POLL)
      .toBe('equal');
    await leave(page);
  } finally {
    await context.close();
  }
});

test('leaving to Title before the scene chunk arrives builds no renderer when it does', async ({
  browser,
}) => {
  const holds: (() => Promise<void>)[] = [];
  const { context, page } = await newObservedPlayer(browser, 'Stella', async (p) => {
    await p.route(/\/src\/render\/index\.ts/, (route) => {
      holds.push(() => route.continue());
    });
  });
  try {
    await row(page, 'Stella').getByRole('button', { name: 'Enter world' }).click();
    await untilState(page, 'world');
    await expect.poll(() => holds.length, POLL).toBeGreaterThan(0);
    await page.getByRole('button', { name: 'Back to title' }).click();
    await untilState(page, 'title');
    for (const release of holds) await release();
    await displayFrames(page, 20);
    const seen = await glSeen(page);
    expect(
      `contexts ${seen.contexts}, draws ${seen.draws}, canvas size writes ${seen.sizeWrites}`,
      'after the late scene chunk ran while Title is up',
    ).toBe('contexts 0, draws 0, canvas size writes 0');
    await expect(page.locator('#scene')).toBeHidden();
    // and the next visit to the world builds it once and draws
    await enter(page, 'Stella');
    await expect.poll(async () => (await glSeen(page)).draws, POLL).toBeGreaterThan(0);
    expect((await glSeen(page)).contexts).toBe(1);
    await leave(page);
  } finally {
    await context.close();
  }
});

test('the production build serves no test hook', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1:5402' });
  const page = await context.newPage();
  const scripts: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.endsWith('.js')) scripts.push(new URL(r.url()).pathname);
  });
  try {
    await page.goto('/');
    await expect(page.locator('#status')).toHaveText(/^Server online · protocol v\d+$/);
    await expect(page.locator('[data-role=roster]')).toBeAttached();
    await createCharacter(page, 'Mia');
    // Title: the entry chunk only. The scene chunk (Three.js) is not asked for before Loading.
    expect(scripts, 'script requests at Title').toHaveLength(1);
    await row(page, 'Mia').getByRole('button', { name: 'Enter world' }).click();
    await expect.poll(() => scripts.length, POLL).toBeGreaterThan(1);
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
