import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { archetypePreset, encodeAppearance } from '@stansworld/characters';
import { fakeWebp } from '../../apps/server/src/testing';
import {
  Client,
  b64,
  catalog,
  lookCode,
  playerIdOf,
  snapshot,
  startHarness,
  withCharacter,
  type Harness,
} from './harness';

const TTL = 7 * 24 * 3_600_000;

let h: Harness;
let ada: Client;
beforeEach(async () => {
  h = await startHarness();
  ada = new Client(h);
});
afterEach(() => h.close());

describe('identity', () => {
  it('issues a random token in an HttpOnly cookie with the required flags, only once', async () => {
    const first = await ada.me();
    expect(first.status).toBe(200);
    const setCookie = first.headers.get('set-cookie')!;
    expect(setCookie).toMatch(
      /^stansworld_id=[A-Za-z0-9_-]{22}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=31536000$/,
    );
    expect((await ada.me()).headers.get('set-cookie')).toBeNull();
    const other = await new Client(h).me();
    expect(other.headers.get('set-cookie')).not.toBe(setCookie);
  });

  it('stores only the SHA-256 of the token: the token appears nowhere in the database files', async () => {
    await withCharacter(ada);
    const token = ada.cookie.split('=')[1];
    const db = new DatabaseSync(h.dbPath, { readOnly: true });
    const players = db.prepare('SELECT id FROM players').all();
    db.close();
    expect(players).toHaveLength(1);
    const expected = createHash('sha256').update(Buffer.from(token, 'base64url')).digest();
    expect(Buffer.from(players[0].id as Uint8Array).equals(expected)).toBe(true);
    const files = readdirSync(h.tmp.dir);
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const bytes = readFileSync(h.tmp.file(name));
      expect(bytes.toString('latin1')).not.toContain(token);
      expect(bytes.includes(Buffer.from(token, 'base64url'))).toBe(false);
    }
  });

  it('gives an unknown or malformed cookie a fresh identity and refuses writes without one', async () => {
    const stranger = new Client(h);
    stranger.cookie = 'stansworld_id=AAAAAAAAAAAAAAAAAAAAAA';
    const res = await stranger.me();
    expect(res.headers.get('set-cookie')).not.toBeNull();
    expect(res.json.characters).toEqual([]);
    const forged = new Client(h);
    forged.cookie = 'stansworld_id=AAAAAAAAAAAAAAAAAAAAAA';
    const write = await forged.create('Ada', lookCode(0));
    expect([write.status, write.json.error]).toEqual([401, 'no_identity']);
    const anon = await new Client(h).create('Ada', lookCode(0));
    expect(anon.status).toBe(401);
  });

  it('has no ?player= shortcut', async () => {
    await withCharacter(ada);
    const token = ada.cookie.split('=')[1];
    const res = await new Client(h).send('GET', `/api/me?player=${token}`);
    expect(res.json.characters).toEqual([]);
  });
});

describe('GET /api/me', () => {
  it('lists characters with id, name, look, revision, state, position, lastActiveAt, expiresAt and the world info', async () => {
    const created = await withCharacter(ada);
    const res = await ada.me();
    expect(res.json).toMatchObject({
      seed: 1234,
      worldHash: 0xabcd,
      epochMs: h.store.worldEpochMs,
      serverTimeMs: h.clock.now(),
    });
    expect(res.headers.get('cache-control')).toBe('no-store');
    const [c] = res.json.characters;
    expect(c).toEqual({
      id: created.id,
      name: 'Ada',
      appearance: lookCode(0),
      revision: 1,
      state: 'asleep',
      x: expect.any(Number),
      z: expect.any(Number),
      lastActiveAt: h.clock.now(),
      expiresAt: h.clock.now() + TTL,
    });
    expect(Buffer.from(c.appearance, 'base64url')).toHaveLength(24);
    const ring = Math.hypot(c.x - 512, c.z - 512);
    expect(ring).toBeGreaterThanOrEqual(2);
    expect(ring).toBeLessThanOrEqual(4);
  });

  it('shows an awake character without an expiry and renders a bad stored look as its preset', async () => {
    const created = await withCharacter(ada);
    h.store.wakeCharacter(playerIdOf(ada), created.id);
    expect((await ada.me()).json.characters[0]).toMatchObject({ state: 'awake', expiresAt: null });
    h.store.sleepCharacter(created.id, { x: 5, z: 5 });
    const db = new DatabaseSync(h.dbPath);
    // female body, cosmonaut archetype, every other field out of range
    const broken = Uint8Array.from({ length: 24 }, (_, i) => (i === 0 ? 3 : i === 1 ? 1 : 200));
    db.prepare('UPDATE characters SET appearance = ? WHERE id = ?').run(broken, created.id);
    db.close();
    const shown = (await ada.me()).json.characters[0];
    expect(shown.appearance).toBe(b64(encodeAppearance(archetypePreset(catalog, 1, 'female'))));
  });

  it('survives a server restart: the same cookie still reaches the same characters', async () => {
    await withCharacter(ada);
    await h.restart();
    const res = await ada.me();
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.json.characters).toHaveLength(1);
  });
});

describe('origin', () => {
  it('refuses every write without an allowed Origin and saves nothing', async () => {
    const created = await withCharacter(ada);
    const before = snapshot(h, ada);
    for (const origin of [null, 'null', 'http://evil.example', 'http://127.0.0.1:5401']) {
      const results = await Promise.all([
        ada.send('POST', '/api/characters', {
          body: { name: 'Eve', appearance: lookCode(1) },
          origin,
        }),
        ada.send('PATCH', `/api/characters/${created.id}`, { body: { name: 'Eve' }, origin }),
        ada.send('DELETE', `/api/characters/${created.id}`, { origin }),
        ada.send('PUT', `/api/characters/${created.id}/thumb`, { raw: fakeWebp(), origin }),
      ]);
      for (const r of results)
        expect([r.status, r.json?.error]).toEqual([403, 'origin_not_allowed']);
    }
    expect(snapshot(h, ada)).toBe(before);
    expect(h.store.getThumb(created.id)).toBeUndefined();
    expect((await ada.send('GET', '/api/me', { origin: null })).status).toBe(200);
  });
});
