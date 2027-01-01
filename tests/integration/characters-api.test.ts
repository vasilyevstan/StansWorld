import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeAppearance } from '@stansworld/characters';
import { purgeExpired } from '../../apps/server/src/expiry';
import { fakeWebp } from '../../apps/server/src/testing';
import {
  Client,
  b64,
  lookCode,
  lookOf,
  playerIdOf,
  snapshot,
  startHarness,
  withCharacter,
  type Harness,
} from './harness';

const DAY = 24 * 3_600_000;
const TTL = 7 * DAY;

let h: Harness;
let ada: Client;
beforeEach(async () => {
  h = await startHarness();
  ada = new Client(h);
});
afterEach(() => h.close());

const purge = () => purgeExpired(h.store, h.clock.now(), TTL, () => {});
const patch = (id: number, body: unknown) => ada.send('PATCH', `/api/characters/${id}`, { body });

describe('POST /api/characters', () => {
  it('creates an asleep character with revision 1 and last_active_at = now', async () => {
    await ada.me();
    const res = await ada.create('  Ada  ', lookCode(2));
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({
      name: 'Ada',
      revision: 1,
      state: 'asleep',
      lastActiveAt: h.clock.now(),
      appearance: lookCode(2),
    });
  });

  it('throttles: burst of 5, the 6th within a minute is refused, and it refills with the clock', async () => {
    await ada.me();
    for (let i = 0; i < 5; i++)
      expect((await ada.create(`Ada ${i}`, lookCode(i))).status).toBe(201);
    const sixth = await ada.create('Sixth', lookCode(6));
    expect(sixth.status).toBe(429);
    expect(sixth.json).toMatchObject({ error: 'rate_limited', retryAfterMs: 60_000 });
    expect(snapshot(h, ada)).not.toContain('Sixth');
    h.clock.advance(59_999);
    expect((await ada.create('Sixth', lookCode(6))).status).toBe(429);
    h.clock.advance(1);
    expect((await ada.create('Sixth', lookCode(6))).status).toBe(201);
    expect((await ada.create('Seventh', lookCode(7))).status).toBe(429);
    const bob = new Client(h);
    await bob.me();
    expect((await bob.create('Bob', lookCode(0))).status).toBe(201);
  });

  it('refuses an invalid appearance, saving nothing and spending no throttle token', async () => {
    await ada.me();
    const good = encodeAppearance(lookOf(0));
    const mutate = (i: number, v: number) =>
      b64(Uint8Array.from(good, (x, j) => (j === i ? v : x)));
    const badLooks: [string, string][] = [
      ['length', b64(good.slice(0, 23))],
      ['length', b64(new Uint8Array(25))],
      ['length', 'AAAA'],
      ['length', `${lookCode(0)}=`],
      ['version', mutate(0, 4)],
      ['reserved', mutate(20, 1)],
      ['archetype', mutate(1, 99)],
      ['skin', mutate(2, 250)],
      ['haircut', mutate(3, 250)],
      ['hair_colour', mutate(4, 250)],
      ['slot', mutate(5, 250)],
      ['slot', mutate(6, 0)],
      ['colourway', mutate(12, 250)],
    ];
    for (const [reason, appearance] of badLooks) {
      const res = await ada.create('Ada', appearance);
      expect([res.status, res.json.error, res.json.reason]).toEqual([
        422,
        'invalid_appearance',
        reason,
      ]);
    }
    expect((await ada.me()).json.characters).toEqual([]);
    for (let i = 0; i < 5; i++)
      expect((await ada.create(`Ada ${i}`, lookCode(i))).status).toBe(201);
  });

  it('refuses a blocked, too-long, too-short or malformed name, and a bad body, saving nothing', async () => {
    await ada.me();
    const badNames: [string, string][] = [
      ['', 'length'],
      ['A', 'length'],
      ['A'.repeat(17), 'length'],
      ['日'.repeat(11), 'bytes'],
      ['Ada<script>', 'characters'],
      ['Ada  Lovelace', 'spaces'],
      ['Sh1t', 'blocked'],
    ];
    for (const [name, problem] of badNames) {
      const res = await ada.create(name, lookCode(0));
      expect([res.status, res.json.error, res.json.problem]).toEqual([
        422,
        'invalid_name',
        problem,
      ]);
    }
    const bodies: unknown[] = [
      { name: 5, appearance: lookCode(0) },
      { name: 'Ada', appearance: 7 },
      { name: 'Ada' },
      { name: 'Ada', appearance: lookCode(0), extra: 1 },
      [],
      'not json',
    ];
    for (const body of bodies) {
      expect((await ada.send('POST', '/api/characters', { body })).status).toBe(400);
    }
    expect(
      (await ada.send('POST', '/api/characters', { body: {}, type: 'text/plain' })).status,
    ).toBe(415);
    const huge = { name: 'A'.repeat(5000), appearance: lookCode(0) };
    expect((await ada.send('POST', '/api/characters', { body: huge })).status).toBe(413);
    expect((await ada.me()).json.characters).toEqual([]);
  });
});

describe('PATCH /api/characters/:id', () => {
  it('takes one monotonic sample per edit', async () => {
    const created = await withCharacter(ada);
    const before = h.clock.monoReads;
    const res = await patch(created.id, { name: 'Bea', appearance: lookCode(3, 'female') });
    expect(res.status).toBe(200);
    expect(h.clock.monoReads - before).toBe(1);
  });

  it('renames and re-looks a sleeping character, bumping the revision and keeping last_active_at', async () => {
    const created = await withCharacter(ada);
    h.clock.advance(3 * DAY);
    const renamed = await patch(created.id, { name: 'Bea' });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toMatchObject({
      name: 'Bea',
      revision: 2,
      lastActiveAt: created.lastActiveAt,
      expiresAt: created.lastActiveAt + TTL,
    });
    const relooked = await patch(created.id, { appearance: lookCode(3, 'female') });
    expect(relooked.json).toMatchObject({
      revision: 3,
      appearance: lookCode(3, 'female'),
      lastActiveAt: created.lastActiveAt,
    });
    h.clock.advance(10_000);
    const both = await patch(created.id, { name: 'Cy', appearance: lookCode(4) });
    expect(both.json.revision).toBe(4);
    const noop = await patch(created.id, { name: 'Cy', appearance: lookCode(4) });
    expect([noop.status, noop.json.revision]).toEqual([200, 4]);
    expect(h.store.getCharacter(created.id)?.lastActiveAt).toBe(created.lastActiveAt);
  });

  it('refuses an awake character with 409', async () => {
    const created = await withCharacter(ada);
    h.store.wakeCharacter(playerIdOf(ada), created.id);
    const before = snapshot(h, ada);
    const res = await patch(created.id, { name: 'Bea' });
    expect([res.status, res.json.error]).toEqual([409, 'not_asleep']);
    expect(snapshot(h, ada)).toBe(before);
  });

  it('refuses bad edits without saving or bumping the revision', async () => {
    const created = await withCharacter(ada);
    const good = encodeAppearance(lookOf(0));
    const bad = [
      { name: 'Sh1t' },
      { name: 'A' },
      { name: 'A'.repeat(17) },
      { name: 'Ä'.repeat(17) },
      { appearance: b64(Uint8Array.from(good, (x, j) => (j === 5 ? 250 : x))) },
      { appearance: b64(Uint8Array.from(good, (x, j) => (j === 23 ? 1 : x))) },
      { name: 'Fine', appearance: b64(good.slice(0, 5)) },
      { name: 'Fine', appearance: b64(Uint8Array.from(good, (x, j) => (j === 1 ? 77 : x))) },
      {},
    ];
    const before = snapshot(h, ada);
    for (const body of bad) {
      const res = await patch(created.id, body);
      expect(res.status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    }
    expect(snapshot(h, ada)).toBe(before);
    expect(h.store.getCharacter(created.id)?.revision).toBe(1);
    expect((await patch(created.id, { name: 'Fine' })).json.revision).toBe(2);
  });

  it('limits renames to 1 per 10 s and looks to 4 per second, refusing without saving', async () => {
    const created = await withCharacter(ada);
    expect((await patch(created.id, { name: 'Bea' })).status).toBe(200);
    const second = await patch(created.id, { name: 'Cy' });
    expect([second.status, second.json.error, second.json.retryAfterMs]).toEqual([
      429,
      'rate_limited',
      10_000,
    ]);
    expect(h.store.getCharacter(created.id)?.name).toBe('Bea');
    h.clock.advance(9_999);
    expect((await patch(created.id, { name: 'Cy' })).status).toBe(429);
    h.clock.advance(1);
    expect((await patch(created.id, { name: 'Cy' })).status).toBe(200);

    for (let i = 1; i <= 4; i++) {
      expect((await patch(created.id, { appearance: lookCode(i) })).status).toBe(200);
    }
    const fifth = await patch(created.id, { appearance: lookCode(5) });
    expect([fifth.status, fifth.json.error]).toEqual([429, 'rate_limited']);
    expect(h.store.getCharacter(created.id)?.revision).toBe(3 + 4);
    h.clock.advance(250);
    expect((await patch(created.id, { appearance: lookCode(5) })).status).toBe(200);
  });

  it('spends nothing when a combined edit is refused by one of its limits', async () => {
    const created = await withCharacter(ada);
    expect((await patch(created.id, { name: 'Bea' })).status).toBe(200);
    for (let i = 1; i <= 3; i++)
      expect((await patch(created.id, { appearance: lookCode(i) })).status).toBe(200);
    // the rename bucket is empty: the combined edit fails and must keep the last look token
    expect((await patch(created.id, { name: 'Cy', appearance: lookCode(9) })).status).toBe(429);
    expect((await patch(created.id, { appearance: lookCode(9) })).status).toBe(200);
  });
});

describe('ownership', () => {
  it('answers 404, never 403, for a foreign id and changes nothing', async () => {
    const mine = await withCharacter(ada, 'Ada');
    const eve = new Client(h);
    await eve.me();
    await ada.send('PUT', `/api/characters/${mine.id}/thumb`, { raw: fakeWebp() });
    const before = snapshot(h, ada);
    const thumb = h.store.getThumb(mine.id);
    expect(thumb).toBeDefined();

    const missing = await eve.send('PATCH', '/api/characters/99999', { body: { name: 'Eve' } });
    const foreign = await eve.send('PATCH', `/api/characters/${mine.id}`, {
      body: { name: 'Eve' },
    });
    expect([foreign.status, foreign.json]).toEqual([missing.status, missing.json]);
    expect(foreign.status).toBe(404);
    const relook = await eve.send('PATCH', `/api/characters/${mine.id}`, {
      body: { appearance: lookCode(3) },
    });
    expect(relook.status).toBe(404);
    expect((await eve.send('DELETE', `/api/characters/${mine.id}`)).status).toBe(404);
    const put = await eve.send('PUT', `/api/characters/${mine.id}/thumb`, { raw: fakeWebp(80) });
    expect(put.status).toBe(404);
    expect((await eve.send('GET', `/api/characters/${mine.id}/thumb`)).status).toBe(404);
    expect((await eve.me()).json.characters).toEqual([]);
    expect(snapshot(h, ada)).toBe(before);
    expect(h.store.getThumb(mine.id)).toEqual(thumb);
    expect((await patch(mine.id, { name: 'Bea' })).status).toBe(200);
  });

  it('answers 404 for malformed ids and 405 for unsupported methods', async () => {
    await ada.me();
    for (const id of ['0', '01', 'abc', '-1', '1e3', '99999999999999999999']) {
      expect((await ada.send('DELETE', `/api/characters/${id}`)).status).toBe(404);
    }
    expect((await ada.send('GET', '/api/characters/5')).status).toBe(405);
    expect((await ada.send('GET', '/api/characters')).status).toBe(405);
    expect((await ada.send('POST', '/api/me')).status).toBe(405);
    expect((await ada.send('POST', '/api/characters/5/thumb')).status).toBe(405);
    expect((await ada.send('GET', '/api/nothing')).status).toBe(404);
  });
});

describe('DELETE /api/characters/:id', () => {
  it('deletes your own sleeping character and its thumbnail', async () => {
    const created = await withCharacter(ada);
    await ada.send('PUT', `/api/characters/${created.id}/thumb`, { raw: fakeWebp() });
    expect((await ada.send('DELETE', `/api/characters/${created.id}`)).status).toBe(204);
    expect(h.store.getCharacter(created.id)).toBeUndefined();
    expect(h.store.getThumb(created.id)).toBeUndefined();
    expect((await ada.me()).json.characters).toEqual([]);
    expect((await ada.send('DELETE', `/api/characters/${created.id}`)).status).toBe(404);
  });

  it('refuses an awake character with 409 and keeps it', async () => {
    const created = await withCharacter(ada);
    h.store.wakeCharacter(playerIdOf(ada), created.id);
    const res = await ada.send('DELETE', `/api/characters/${created.id}`);
    expect([res.status, res.json.error]).toEqual([409, 'not_asleep']);
    expect(h.store.getCharacter(created.id)?.state).toBe(1);
    h.store.sleepCharacter(created.id, { x: 5, z: 5 });
    expect((await ada.send('DELETE', `/api/characters/${created.id}`)).status).toBe(204);
  });
});

describe('thumbnails', () => {
  it('stores a WebP up to 4 KB and serves it with an ETag that follows the revision', async () => {
    const created = await withCharacter(ada);
    const url = `/api/characters/${created.id}/thumb`;
    expect((await ada.send('GET', url)).status).toBe(404);
    const webp = fakeWebp(4096);
    expect((await ada.send('PUT', url, { raw: webp })).status).toBe(200);
    const got = await ada.send('GET', url);
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('image/webp');
    expect(got.headers.get('cache-control')).toBe('private, no-cache');
    expect(Buffer.from(got.bytes).equals(Buffer.from(webp))).toBe(true);
    const etag = got.headers.get('etag')!;
    const cached = await ada.send('GET', url, { headers: { 'if-none-match': etag } });
    expect([cached.status, cached.bytes.length]).toEqual([304, 0]);

    await patch(created.id, { name: 'Bea' });
    const afterRename = await ada.send('GET', url, { headers: { 'if-none-match': etag } });
    expect(afterRename.status).toBe(200);
    expect(afterRename.headers.get('etag')).not.toBe(etag);

    await patch(created.id, { appearance: lookCode(5) });
    expect((await ada.send('GET', url)).status).toBe(404);
  });

  it('refuses wrong magic bytes, a lying RIFF size, a wrong type and oversize uploads, saving nothing', async () => {
    const created = await withCharacter(ada);
    const url = `/api/characters/${created.id}/thumb`;
    const png = Uint8Array.from([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      ...new Array(60).fill(1),
    ]);
    const trailing = new Uint8Array(65);
    trailing.set(fakeWebp(64));
    const cases: [Uint8Array, number, string?][] = [
      [png, 415],
      [new Uint8Array(0), 415],
      [trailing, 415],
      [fakeWebp(4097), 413],
      [new Uint8Array(100_000), 413],
      [fakeWebp(64), 415, 'image/png'],
    ];
    for (const [raw, status, type] of cases) {
      expect((await ada.send('PUT', url, { raw, type })).status).toBe(status);
    }
    expect(h.store.getThumb(created.id)).toBeUndefined();
    expect((await ada.send('PUT', url, { raw: fakeWebp(4096) })).status).toBe(200);
  });
});

describe('inactivity expiry', () => {
  it('keeps a character at TTL - 1 ms; at the TTL it leaves the roster, cannot be woken, edited or deleted, and the purge removes it', async () => {
    const created = await withCharacter(ada);
    const bystander = await withCharacter(new Client(h), 'Bystander');
    h.clock.advance(TTL - 1);
    const ids = (await ada.me()).json.characters.map((c: { id: number }) => c.id);
    expect(ids).toEqual([created.id]);
    expect(purge()).toEqual([]);

    h.clock.advance(1);
    expect((await ada.me()).json.characters).toEqual([]);
    expect(h.store.wakeCharacter(playerIdOf(ada), created.id)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(h.store.getCharacter(created.id)?.state).toBe(0);
    expect((await patch(created.id, { name: 'Bea' })).status).toBe(404);
    expect((await ada.send('DELETE', `/api/characters/${created.id}`)).status).toBe(404);
    const put = await ada.send('PUT', `/api/characters/${created.id}/thumb`, { raw: fakeWebp() });
    expect(put.status).toBe(404);
    expect(h.store.getCharacter(created.id)).toBeDefined();

    expect(purge().sort()).toEqual([created.id, bystander.id].sort());
    expect(h.store.getCharacter(created.id)).toBeUndefined();
  });

  it('never purges an awake character, and a wake restarts the week', async () => {
    const created = await withCharacter(ada);
    h.clock.advance(TTL - 1);
    expect(h.store.wakeCharacter(playerIdOf(ada), created.id).ok).toBe(true);
    h.clock.advance(TTL);
    expect(purge()).toEqual([]);
    expect((await ada.me()).json.characters[0]).toMatchObject({ state: 'awake', expiresAt: null });
    h.store.sleepCharacter(created.id, { x: 5, z: 5 });
    h.clock.advance(TTL - 1);
    expect(purge()).toEqual([]);
    h.clock.advance(1);
    expect(purge()).toEqual([created.id]);
  });

  it('counts wall-clock time while the server is off and honours a short configured TTL', async () => {
    await h.close();
    h = await startHarness({}, 3_600_000);
    ada = new Client(h);
    await withCharacter(ada);
    await h.restart();
    h.clock.advance(3_600_000 - 1);
    expect((await ada.me()).json.characters).toHaveLength(1);
    await h.restart();
    h.clock.advance(1);
    expect((await ada.me()).json.characters).toEqual([]);
  });
});

describe('crash recovery through a restart', () => {
  it('puts an awake character to sleep with its saved time and does not extend the TTL', async () => {
    const created = await withCharacter(ada);
    h.store.wakeCharacter(playerIdOf(ada), created.id);
    const savedAt = h.clock.now();
    h.clock.advance(TTL - 1);
    await h.restart(); // the process died with the character awake
    const [c] = (await ada.me()).json.characters;
    expect(c).toMatchObject({ state: 'asleep', lastActiveAt: savedAt });
    h.clock.advance(1);
    expect((await ada.me()).json.characters).toEqual([]);
  });
});
