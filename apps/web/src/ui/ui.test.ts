import { describe, expect, it } from 'vitest';
import { decodeAppearance, loadCatalog, APPEARANCE_CODE_BYTES } from '@stansworld/characters';
import { removalText, serverNow } from './countdown';
import { overlayFor, titleNotice } from './overlay';
import { rosterRows } from './roster';
import {
  createCharacter,
  defaultAppearanceCode,
  describeCreateFailure,
  fetchMe,
  parseMe,
  type RosterCharacter,
} from './api';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('removalText', () => {
  it('awake characters have none', () => {
    expect(removalText(null, 5)).toBeUndefined();
  });
  it('counts days, then hours, then under an hour, rounding down at each boundary', () => {
    expect(removalText(10 * DAY, 0)).toBe('removed in 10 d');
    expect(removalText(DAY, 0)).toBe('removed in 1 d');
    expect(removalText(DAY + DAY / 2, 0)).toBe('removed in 1 d');
    expect(removalText(DAY - 1, 0)).toBe('removed in 23 h');
    expect(removalText(HOUR, 0)).toBe('removed in 1 h');
    expect(removalText(HOUR - 1, 0)).toBe('removed in < 1 h');
    expect(removalText(0, 0)).toBe('removed in < 1 h');
    expect(removalText(0, 5 * DAY)).toBe('removed in < 1 h');
  });
  it('a character that fell asleep a few seconds ago (the 7 day TTL minus 5 s) has 6 d left', () => {
    // The browser flow asserts this same literal for a character it just put to sleep.
    expect(removalText(7 * DAY - 5_000, 0)).toBe('removed in 6 d');
  });
  it('uses the expiry minus the server clock', () => {
    expect(removalText(100 * DAY + 3 * DAY, 100 * DAY)).toBe('removed in 3 d');
  });
});

describe('serverNow', () => {
  it('adds the time passed here since the fetch, never a negative amount', () => {
    expect(serverNow(1000, 200, 700)).toBe(1500);
    expect(serverNow(1000, 200, 100)).toBe(1000);
  });
});

describe('overlayFor (plan 8.1 texts)', () => {
  it('asleep by the server idling, a restart and an out-of-sync kick', () => {
    expect(overlayFor({ kind: 'asleep', cause: 'asleep' })?.text).toBe(
      'You fell asleep — press any key',
    );
    expect(overlayFor({ kind: 'asleep', cause: 'restart' })?.text).toBe(
      'The world restarted — press any key',
    );
    expect(overlayFor({ kind: 'asleep', cause: 'kicked' })?.text).toBe(
      'Connection out of sync — your character is sleeping',
    );
  });
  it('busy and full answer any key and say so', () => {
    expect(overlayFor({ kind: 'busy' })).toMatchObject({
      text: 'Already playing in another tab — press any key to retry',
      anyKey: true,
      backToTitle: true,
    });
    expect(overlayFor({ kind: 'full' })).toMatchObject({
      text: 'World is full — press any key to retry',
      anyKey: true,
      backToTitle: true,
    });
  });
  it('disconnected does not take a key and offers the way out', () => {
    expect(overlayFor({ kind: 'disconnected' })).toEqual({
      text: 'Reconnecting…',
      anyKey: false,
      reload: false,
      backToTitle: true,
    });
  });
  it('outdated offers reload and the way out, and no key', () => {
    for (const cause of ['version', 'protocol', 'world']) {
      expect(overlayFor({ kind: 'outdated', cause })).toMatchObject({
        anyKey: false,
        reload: true,
        backToTitle: true,
      });
    }
    expect(overlayFor({ kind: 'outdated', cause: 'world' })?.text).not.toBe(
      overlayFor({ kind: 'outdated', cause: 'version' })?.text,
    );
  });
  it('only asleep, busy and full take any key, and only the waiting states have no exit', () => {
    const kinds = [
      'title',
      'loading',
      'world',
      'asleep',
      'disconnected',
      'busy',
      'full',
      'outdated',
    ];
    const anyKey = kinds.filter((kind) => overlayFor({ kind, cause: 'asleep' })?.anyKey);
    expect(anyKey).toEqual(['asleep', 'busy', 'full']);
    expect(overlayFor({ kind: 'title', cause: 'start' })).toBeUndefined();
    expect(overlayFor({ kind: 'world' })).toBeUndefined();
    expect(overlayFor({ kind: 'loading' })?.backToTitle).toBe(false);
  });
});

describe('titleNotice', () => {
  it('says what went wrong after a failed or ended session and nothing otherwise', () => {
    expect(titleNotice({ kind: 'title', cause: 'connect_failed' })).toMatch(/Could not connect/);
    expect(titleNotice({ kind: 'title', cause: 'grace_over' })).toMatch(/is sleeping/);
    expect(titleNotice({ kind: 'title', cause: 'unavailable' })).toMatch(/not available/);
    expect(titleNotice({ kind: 'title', cause: 'start' })).toBeUndefined();
    expect(titleNotice({ kind: 'title', cause: 'back' })).toBeUndefined();
    expect(titleNotice({ kind: 'world', cause: 'connect_failed' })).toBeUndefined();
  });
});

const row = (over: Partial<RosterCharacter>): RosterCharacter => ({
  id: 1,
  name: 'Anna',
  state: 'asleep',
  x: 0,
  z: 0,
  lastActiveAt: 0,
  expiresAt: 30 * DAY,
  ...over,
});

describe('rosterRows', () => {
  it('sorts by last activity, newest first, ties by id', () => {
    const rows = rosterRows(
      [
        row({ id: 3, lastActiveAt: 5 }),
        row({ id: 1, lastActiveAt: 9 }),
        row({ id: 2, lastActiveAt: 5 }),
      ],
      0,
    );
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3]);
  });
  it('shows the removal countdown only for the asleep', () => {
    const [awake, asleep] = rosterRows(
      [
        row({ id: 1, state: 'awake', expiresAt: null, lastActiveAt: 2 }),
        row({ id: 2, lastActiveAt: 1 }),
      ],
      0,
    );
    expect(awake).toMatchObject({ status: 'awake', removal: undefined });
    expect(asleep).toMatchObject({ status: 'asleep', removal: 'removed in 30 d' });
  });
  it('does not reorder its input', () => {
    const input = [row({ id: 1, lastActiveAt: 1 }), row({ id: 2, lastActiveAt: 2 })];
    rosterRows(input, 0);
    expect(input.map((r) => r.id)).toEqual([1, 2]);
  });
});

describe('parseMe', () => {
  const good = {
    characters: [
      {
        id: 4,
        name: 'Bo',
        appearance: 'x',
        revision: 1,
        state: 'awake',
        x: 1,
        z: 2,
        lastActiveAt: 3,
        expiresAt: null,
      },
    ],
    serverTimeMs: 99,
  };
  it('keeps what the title needs', () => {
    expect(parseMe(good)).toEqual({
      characters: [
        { id: 4, name: 'Bo', state: 'awake', x: 1, z: 2, lastActiveAt: 3, expiresAt: null },
      ],
      serverTimeMs: 99,
    });
  });
  it('refuses a body that is not the shape', () => {
    expect(parseMe(null)).toBeUndefined();
    expect(parseMe('x')).toBeUndefined();
    expect(parseMe({ ...good, serverTimeMs: 'now' })).toBeUndefined();
    expect(parseMe({ ...good, characters: {} })).toBeUndefined();
    expect(parseMe({ ...good, characters: [null] })).toBeUndefined();
    for (const [key, bad] of [
      ['id', '4'],
      ['name', 4],
      ['state', 'dead'],
      ['x', NaN],
      ['z', null],
      ['lastActiveAt', 'x'],
      ['expiresAt', undefined],
    ] as const) {
      const characters = [{ ...good.characters[0], [key]: bad }];
      expect(parseMe({ ...good, characters })).toBeUndefined();
    }
  });
});

describe('describeCreateFailure', () => {
  it('tells a name problem apart, a rate limit and the rest', () => {
    const seen = new Set(
      ['length', 'characters', 'spaces', 'bytes'].map((problem) =>
        describeCreateFailure(422, { error: 'invalid_name', problem }),
      ),
    );
    expect(seen.size).toBe(4);
    expect(describeCreateFailure(422, { error: 'invalid_name', problem: '?' })).toMatch(
      /not allowed/,
    );
    expect(describeCreateFailure(429, { error: 'rate_limited' })).toMatch(/Too many/);
    expect(describeCreateFailure(422, { error: 'invalid_appearance' })).toMatch(/look/);
    expect(describeCreateFailure(500, undefined)).toMatch(/could not be created/);
    expect(describeCreateFailure(422, null)).toMatch(/could not be created/);
  });
});

describe('defaultAppearanceCode', () => {
  it('is a base64url code the server decodes to the male cosmonaut', () => {
    const code = defaultAppearanceCode();
    expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const bytes = Uint8Array.from(Buffer.from(code, 'base64url'));
    expect(bytes.length).toBe(APPEARANCE_CODE_BYTES);
    const decoded = decodeAppearance(loadCatalog(), bytes);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.appearance.body).toBe('male');
      expect(decoded.appearance.archetype).toBe(1);
    }
  });
});

describe('createCharacter and fetchMe', () => {
  it('posts the name and the look as JSON', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('{}', { status: 201 }));
    }) as unknown as typeof fetch;
    expect(await createCharacter(fetcher, 'Anna')).toEqual({ ok: true });
    expect(calls[0].url).toBe('/api/characters');
    expect(calls[0].init.method).toBe('POST');
    expect(new Headers(calls[0].init.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      name: 'Anna',
      appearance: defaultAppearanceCode(),
    });
  });
  it('reports a refusal, an unreadable refusal and an unreachable server', async () => {
    const answer = (status: number, body: string) =>
      (() => Promise.resolve(new Response(body, { status }))) as unknown as typeof fetch;
    expect(
      await createCharacter(answer(422, '{"error":"invalid_name","problem":"length"}'), 'A'),
    ).toEqual({ ok: false, message: 'A name has 2 to 16 characters.' });
    expect(await createCharacter(answer(502, '<html>'), 'Anna')).toMatchObject({ ok: false });
    const down = (() => Promise.reject(new Error('down'))) as unknown as typeof fetch;
    expect(await createCharacter(down, 'Anna')).toEqual({
      ok: false,
      message: 'The server is unreachable.',
    });
  });
  it('fetchMe is undefined on an error status, a bad body or no server', async () => {
    const ok = (() =>
      Promise.resolve(
        new Response('{"characters":[],"serverTimeMs":5}', { status: 200 }),
      )) as unknown as typeof fetch;
    expect(await fetchMe(ok)).toEqual({ characters: [], serverTimeMs: 5 });
    const bad = (() =>
      Promise.resolve(new Response('{}', { status: 200 }))) as unknown as typeof fetch;
    expect(await fetchMe(bad)).toBeUndefined();
    const status = (() =>
      Promise.resolve(
        new Response('{"characters":[],"serverTimeMs":5}', { status: 500 }),
      )) as unknown as typeof fetch;
    expect(await fetchMe(status)).toBeUndefined();
    expect(
      await fetchMe((() => Promise.reject(new Error('x'))) as unknown as typeof fetch),
    ).toBeUndefined();
  });
});
