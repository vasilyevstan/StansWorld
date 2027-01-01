import { afterEach, describe, expect, it } from 'vitest';
import { ByeReason, type ServerMessage } from '@stansworld/protocol';
import { startWs, type WsClient, type WsFixture } from './ws-harness';

// The room honours IDLE_SLEEP_MS and GRACE_MS (as readConfig hands them to compose): the same
// scenario with shortened values and with the defaults, at the last instant before the deadline
// and at the deadline itself.

let fx: WsFixture | undefined;
afterEach(async () => {
  await fx?.stop();
  fx = undefined;
});

type Of<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;
const find = <T extends ServerMessage['type']>(c: WsClient, type: T): Of<T> | undefined =>
  c.messages.find((m) => m.type === type) as Of<T> | undefined;

async function join(f: WsFixture, c: WsClient, characterId: number): Promise<void> {
  c.send({ type: 'HELLO', version: 1, characterId });
  await f.until(() => find(c, 'WELCOME') !== undefined, 'WELCOME');
}

// One PING and its PONG: the server has handled everything this client sent before it. A socket
// the server already closed fails here at once, not after the test's time limit.
async function sync(f: WsFixture, c: WsClient): Promise<void> {
  if (!c.open) throw new Error('the client socket is closed: the server ended the session');
  const before = c.messages.filter((m) => m.type === 'PONG').length;
  c.send({ type: 'PING', t: 7 });
  await f.until(() => c.messages.filter((m) => m.type === 'PONG').length > before, 'PONG');
}

// Moves the clock by `ms` in steps the silence rule (45 s) cannot notice, keeping the socket
// talking with HEARTBEAT (never activity), and ticks once at the end.
async function pass(f: WsFixture, c: WsClient | undefined, ms: number): Promise<void> {
  for (let left = ms; left > 0;) {
    const step = Math.min(left, 30_000);
    f.clock.advance(step);
    left -= step;
    if (c?.open && left > 0) {
      c.send({ type: 'HEARTBEAT' });
      await sync(f, c);
    }
  }
  f.tick();
}

const awake = (f: WsFixture) => f.app.room.awakeById.size;

describe.each([
  ['shortened', 3_000, 2_000],
  ['default', 120_000, 15_000],
] as const)('%s timers', (label, idleSleepMs, graceMs) => {
  const options = label === 'default' ? {} : { idleSleepMs, graceMs };

  it(`idle: awake 1 ms before ${idleSleepMs} ms of no activity, asleep at ${idleSleepMs} ms`, async () => {
    fx = await startWs(options);
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    await join(fx, c, ids[0]);
    await pass(fx, c, idleSleepMs - 1);
    expect(awake(fx)).toBe(1);
    await sync(fx, c);
    expect(awake(fx)).toBe(1);
    expect(find(c, 'BYE')).toBeUndefined();
    fx.clock.advance(1);
    const f = fx;
    await f.until(() => find(c, 'BYE') !== undefined, 'BYE(asleep)');
    expect(find(c, 'BYE')).toMatchObject({ reason: ByeReason.asleep });
    expect(awake(f)).toBe(0);
  });

  it(`grace: a dropped socket keeps the character awake until ${graceMs} ms, then it sleeps`, async () => {
    fx = await startWs(options);
    const f = fx;
    const { client, ids } = await f.player('Ada');
    const c = await f.connect(client);
    await join(f, c, ids[0]);
    c.ws.close();
    await f.until(() => f.app.room.registeredSessions.size === 0, 'the session to end');
    expect(awake(f)).toBe(1);
    // the idle clock is not what ends it: stay far from it (no activity is recorded either way)
    f.clock.advance(graceMs - 1);
    f.tick();
    expect(awake(f)).toBe(1);
    f.clock.advance(1);
    f.tick();
    expect(awake(f)).toBe(0);
    expect(f.app.store.getCharacter(ids[0])!.state).toBe(0);
  });
});
