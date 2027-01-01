import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decodeServerFrame,
  encodeClientFrame,
  type ClientMessage,
  type ServerMessage,
} from '@stansworld/protocol';
import { TestClock } from '../../apps/server/src/clock';
import { compose, type Composed } from '../../apps/server/src/compose';
import { INACTIVE_TTL_MS } from '../../apps/server/src/expiry';
import { makeTempDir, type TempDir } from '../../apps/server/src/testing';
import { Client, ORIGIN, lookCode, playerIdOf, withCharacter, type Harness } from './harness';

// The server exactly as index.ts composes it (HTTP API, room, purge, limiters), on a real port.
let tmp: TempDir;
let clock: TestClock;
let app: Composed;
let http: Harness;

beforeEach(async () => {
  tmp = makeTempDir('compose-');
  clock = new TestClock();
  app = compose({
    config: { inactiveTtlMs: INACTIVE_TTL_MS, maxAwake: 32, allowedOrigins: [ORIGIN] },
    clock,
    dbPath: tmp.file('stansworld.sqlite'),
    purgeScheduler: { every: () => ({ stop: () => undefined }) },
    log: () => undefined,
  });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = (app.server.address() as AddressInfo).port;
  http = { url: (path: string) => `http://127.0.0.1:${port}${path}` } as Harness;
});
afterEach(async () => {
  await app.stop();
  tmp.remove();
});

function socket(client: Client) {
  const messages: ServerMessage[] = [];
  const session = app.room.connect(playerIdOf(client), {
    send: (frame) => messages.push(...decodeServerFrame(frame)),
    close: () => undefined,
  });
  const send = (...m: ClientMessage[]) => session.receive(encodeClientFrame(m));
  return { messages, send };
}
const code = (n: number) => Uint8Array.from(Buffer.from(lookCode(n), 'base64url'));

async function twoCharacters() {
  const client = new Client(http);
  const a = await withCharacter(client, 'Ada');
  const b = await withCharacter(client, 'Bea');
  return { client, a: a.id, b: b.id };
}

describe('the composed server shares one set of limiters between HTTP and the room', () => {
  it('an HTTP rename, then a room rename of the same player, is REJECT(rate)', async () => {
    const { client, a, b } = await twoCharacters();
    const patched = await client.send('PATCH', `/api/characters/${a}`, { body: { name: 'Adele' } });
    expect(patched.status).toBe(200);
    const s = socket(client);
    s.send({ type: 'HELLO', version: 1, characterId: b });
    s.messages.length = 0;
    s.send({ type: 'RENAME', name: 'Beatrice' });
    expect(s.messages).toEqual([{ type: 'REJECT', reason: 2 }]);
    expect(app.store.getCharacter(b)!.revision).toBe(1);
  });

  it('a room rename, then an HTTP rename, is 429', async () => {
    const { client, a, b } = await twoCharacters();
    const s = socket(client);
    s.send({ type: 'HELLO', version: 1, characterId: b });
    s.send({ type: 'RENAME', name: 'Beatrice' });
    expect(s.messages.at(-1)).toMatchObject({ type: 'PROFILE', name: 'Beatrice', revision: 2 });
    const patched = await client.send('PATCH', `/api/characters/${a}`, { body: { name: 'Adele' } });
    expect(patched.status).toBe(429);
  });

  it('APPEARANCE shares the bucket of 4 in both orders', async () => {
    const { client, a, b } = await twoCharacters();
    const s = socket(client);
    s.send({ type: 'HELLO', version: 1, characterId: b });
    for (let n = 1; n <= 4; n++) s.send({ type: 'APPEARANCE', code: code(n) });
    const blocked = await client.send('PATCH', `/api/characters/${a}`, {
      body: { appearance: lookCode(5) },
    });
    expect(blocked.status).toBe(429);

    clock.advance(1000);
    for (let n = 1; n <= 4; n++) {
      const ok = await client.send('PATCH', `/api/characters/${a}`, {
        body: { appearance: lookCode(n + 5) },
      });
      expect(ok.status).toBe(200);
    }
    s.messages.length = 0;
    s.send({ type: 'APPEARANCE', code: code(5) });
    expect(s.messages).toEqual([{ type: 'REJECT', reason: 2 }]);
  });

  it('spawns around the capsule and reports the room’s real world hash', async () => {
    const { client, b } = await twoCharacters();
    const me = await client.me();
    expect(me.json.worldHash).toBe(1959417345);
    const s = socket(client);
    s.send({ type: 'HELLO', version: 1, characterId: b });
    expect(s.messages[0]).toMatchObject({ type: 'WELCOME', worldHash: 1959417345 });
  });
});
