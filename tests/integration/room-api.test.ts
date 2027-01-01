import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decodeServerFrame,
  encodeClientFrame,
  type ClientMessage,
  type ServerMessage,
} from '@stansworld/protocol';
import { createTestWorld } from '@stansworld/world';
import { INACTIVE_TTL_MS } from '../../apps/server/src/expiry';
import { createLimiters } from '../../apps/server/src/rateLimit';
import { Room } from '../../apps/server/src/room';
import {
  Client,
  catalog,
  lookCode,
  playerIdOf,
  startHarness,
  withCharacter,
  type Harness,
} from './harness';

let h: Harness;
let room: Room;

// The room and the HTTP API run on the same store, clock and limiters, as in index.ts.
beforeEach(async () => {
  const world = createTestWorld('a');
  const clock = { now: () => h.clock.now(), monotonic: () => h.clock.monotonic() };
  const limiters = createLimiters(clock);
  h = await startHarness({
    limiters,
    spawn: (id) => room.spawnFor(id),
    worldInfo: () => ({ seed: 1234, worldHash: room.worldHash }),
  });
  room = new Room({
    store: h.store,
    clock: h.clock,
    catalog,
    world,
    capsule: world.capsule,
    ttlMs: INACTIVE_TTL_MS,
    limiters,
    log: () => {},
  });
});
afterEach(() => h.close());

function socket(client: Client) {
  const messages: ServerMessage[] = [];
  const session = room.connect(playerIdOf(client), {
    send: (frame) => messages.push(...decodeServerFrame(frame)),
    close: () => {},
  });
  const send = (...m: ClientMessage[]) => session.receive(encodeClientFrame(m));
  return { session, messages, send };
}
const join = (client: Client, id: number) => {
  const s = socket(client);
  s.send({ type: 'HELLO', version: 1, characterId: id });
  return s;
};
const patch = (client: Client, id: number, body: unknown) =>
  client.send('PATCH', `/api/characters/${id}`, { body });

describe('the room over the real HTTP API and store', () => {
  it('an awake character cannot be edited or deleted over HTTP (409), and shows as awake', async () => {
    const ada = new Client(h);
    const { id } = await withCharacter(ada, 'Ada');
    const s = join(ada, id);
    expect(s.messages.map((m) => m.type)).toEqual(['WELCOME']);
    expect((await patch(ada, id, { name: 'Nope' })).status).toBe(409);
    expect((await ada.send('DELETE', `/api/characters/${id}`)).status).toBe(409);
    const me = await ada.me();
    expect(me.json.characters[0]).toMatchObject({ name: 'Ada', state: 'awake', revision: 1 });
    s.send({ type: 'SLEEP' });
    expect((await patch(ada, id, { name: 'Ada2' })).status).toBe(200);
  });

  it('HTTP appearance edits and room appearance edits share one bucket of 4', async () => {
    const ada = new Client(h);
    const a = await withCharacter(ada, 'Ada', lookCode(0));
    const b = await ada.create('Bea', lookCode(0));
    for (let n = 1; n <= 4; n++) {
      expect((await patch(ada, a.id, { appearance: lookCode(n) })).status).toBe(200);
    }
    const s = join(ada, b.json.id);
    s.messages.length = 0;
    s.send({ type: 'APPEARANCE', code: Uint8Array.from(Buffer.from(lookCode(5), 'base64url')) });
    expect(s.messages).toEqual([{ type: 'REJECT', reason: 2 }]);
    h.clock.advance(250);
    s.send({ type: 'APPEARANCE', code: Uint8Array.from(Buffer.from(lookCode(5), 'base64url')) });
    expect(s.messages.at(-1)).toMatchObject({ type: 'PROFILE', revision: 2 });
  });

  it('a room rename spends the same bucket as an HTTP rename', async () => {
    const ada = new Client(h);
    const a = await withCharacter(ada, 'Ada');
    const b = await ada.create('Bea', lookCode(0));
    const s = join(ada, b.json.id);
    s.send({ type: 'RENAME', name: 'Beatrice' });
    expect(s.messages.at(-1)).toMatchObject({ type: 'PROFILE', name: 'Beatrice' });
    const blocked = await patch(ada, a.id, { name: 'Adele' });
    expect(blocked.status).toBe(429);
    expect(blocked.json).toMatchObject({ error: 'rate_limited' });
    h.clock.advance(10_000);
    expect((await patch(ada, a.id, { name: 'Adele' })).status).toBe(200);
  });

  it('new characters appear on the room’s ring and wake exactly there; the API reports the real hash', async () => {
    const ada = new Client(h);
    const { id } = await withCharacter(ada, 'Ada');
    const me = await ada.me();
    const mine = me.json.characters[0];
    expect(Math.hypot(mine.x - 100, mine.z - 300)).toBeGreaterThanOrEqual(2);
    expect(Math.hypot(mine.x - 100, mine.z - 300)).toBeLessThanOrEqual(4);
    expect(me.json.worldHash).toBe(1959417345);
    const s = join(ada, id);
    const welcome = s.messages[0];
    expect(welcome).toMatchObject({
      type: 'WELCOME',
      worldHash: 1959417345,
      spawnX: Math.round(mine.x * 64),
      spawnZ: Math.round(mine.z * 64),
    });
  });

  it('a purge that removes an expired character leaves an awake one alone', async () => {
    const ada = new Client(h);
    const bob = new Client(h);
    const awake = await withCharacter(ada, 'Ada');
    const old = await withCharacter(bob, 'Old');
    h.clock.advance(INACTIVE_TTL_MS - 1000);
    join(ada, awake.id);
    h.clock.advance(1000);
    const { purgeExpired } = await import('../../apps/server/src/expiry');
    const removed = purgeExpired(h.store, h.clock.now(), INACTIVE_TTL_MS, () => {});
    expect(removed).toEqual([old.id]);
    expect(h.store.getCharacter(awake.id)).toBeDefined();
    expect((await bob.me()).json.characters).toEqual([]);
    const late = socket(bob);
    late.send({ type: 'HELLO', version: 1, characterId: old.id });
    expect(late.messages).toEqual([{ type: 'BYE', reason: 5 }]);
  });
});
