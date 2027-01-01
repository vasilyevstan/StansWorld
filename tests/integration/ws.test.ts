import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ByeReason, quantise, type ServerMessage } from '@stansworld/protocol';
import { ORIGIN } from './harness';
import { startWs, tryUpgrade, type WsClient, type WsFixture } from './ws-harness';

let fx: WsFixture;
beforeEach(async () => {
  fx = await startWs();
});
afterEach(async () => {
  await fx.stop();
});

type Of<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;
const find = <T extends ServerMessage['type']>(c: WsClient, type: T): Of<T> | undefined =>
  c.messages.find((m) => m.type === type) as Of<T> | undefined;

async function join(client: WsClient, characterId: number): Promise<Of<'WELCOME'>> {
  client.send({ type: 'HELLO', version: 1, characterId });
  await fx.until(() => find(client, 'WELCOME') !== undefined, 'WELCOME');
  return find(client, 'WELCOME')!;
}

// One PING and its PONG: proves the server has handled everything this client sent before it.
async function sync(client: WsClient): Promise<void> {
  const before = client.messages.filter((m) => m.type === 'PONG').length;
  client.send({ type: 'PING', t: 7 });
  await fx.until(() => client.messages.filter((m) => m.type === 'PONG').length > before, 'PONG');
}

const sessionCount = () => fx.app.room.registeredSessions.size;

describe('the upgrade', () => {
  it('accepts the allowed origin with the player cookie', async () => {
    const { client } = await fx.player('Ada');
    const c = await fx.connect(client);
    expect(c.open).toBe(true);
    await fx.until(() => sessionCount() === 1, 'the session');
  });

  it('refuses an Origin outside the allow-list, and a missing one, without a socket', async () => {
    const { client } = await fx.player('Ada');
    const base = { cookie: client.cookie };
    expect(await tryUpgrade(fx.port, { ...base, origin: 'http://evil.example' })).toEqual({
      status: 403,
    });
    expect(await tryUpgrade(fx.port, { ...base })).toEqual({ status: 403 });
    expect(await tryUpgrade(fx.port, { ...base, origin: ORIGIN })).toBe('upgraded');
  });

  it('refuses a missing, malformed or unknown identity cookie, and ignores ?player=', async () => {
    const { client } = await fx.player('Ada');
    const origin = { origin: ORIGIN };
    expect(await tryUpgrade(fx.port, origin)).toEqual({ status: 401 });
    expect(await tryUpgrade(fx.port, { ...origin, cookie: 'stansworld_id=nonsense' })).toEqual({
      status: 401,
    });
    const unknown = 'stansworld_id=' + Buffer.alloc(16, 9).toString('base64url');
    expect(await tryUpgrade(fx.port, { ...origin, cookie: unknown })).toEqual({ status: 401 });
    expect(await tryUpgrade(fx.port, origin, `/ws?player=${client.cookie.split('=')[1]}`)).toEqual({
      status: 401,
    });
  });

  it('serves the upgrade on /ws only', async () => {
    const { client } = await fx.player('Ada');
    const headers = { origin: ORIGIN, cookie: client.cookie };
    expect(await tryUpgrade(fx.port, headers, '/other')).toEqual({ status: 404 });
    expect(await tryUpgrade(fx.port, headers, '/api/ws')).toEqual({ status: 404 });
  });

  it('refuses new upgrades once the net layer has stopped admissions', async () => {
    const { client } = await fx.player('Ada');
    fx.app.net.stop();
    expect(await tryUpgrade(fx.port, { origin: ORIGIN, cookie: client.cookie })).toEqual({
      status: 503,
    });
  });
});

describe('client frames', () => {
  it('a 256-byte frame is handled; a 257-byte one closes the socket', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    await join(c, ids[0]);
    c.sendRaw(new Uint8Array(256).fill(4)); // 256 HEARTBEAT records
    await sync(c);
    expect(c.open).toBe(true);
    c.sendRaw(new Uint8Array(257).fill(4));
    await fx.until(() => c.closed, 'the close');
    expect(c.closeCode).toBe(1009);
    await fx.until(() => sessionCount() === 0, 'the session to end');
  });

  it('a text frame closes the socket', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    await join(c, ids[0]);
    c.sendRaw('hello');
    await fx.until(() => c.closed, 'the close');
    expect(c.closeCode).toBe(1003);
  });

  it.each([
    ['an empty frame', new Uint8Array(0)],
    ['an unknown opcode', Uint8Array.from([99])],
    ['a reserved opcode', Uint8Array.from([250])],
    ['a varint that never ends', Uint8Array.from([9, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80])],
    ['a truncated record', Uint8Array.from([3, 1])],
  ])('%s ends as a closed socket', async (_name, bytes) => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    await join(c, ids[0]);
    c.sendRaw(bytes);
    await fx.until(() => c.closed, 'the close');
    await fx.until(() => sessionCount() === 0, 'the session to end');
  });

  it('a socket that closes reports the disconnect to the room', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    await join(c, ids[0]);
    expect(sessionCount()).toBe(1);
    c.ws.close();
    await fx.until(() => sessionCount() === 0, 'the session to end');
    expect(fx.app.room.awakeById.size).toBe(1); // the 15 s grace is the room's
  });
});

describe('timers on the injected clock', () => {
  it('the net layer registers one 100 ms tick', () => {
    expect(fx.sched.periods().filter((ms) => ms === 100)).toEqual([100]);
  });

  it('the 5 s HELLO deadline closes a silent socket at 5,000 ms and not at 4,999', async () => {
    const { client } = await fx.player('Ada');
    const c = await fx.connect(client);
    await fx.until(() => sessionCount() === 1, 'the session');
    fx.clock.advance(4_999);
    fx.tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(c.open).toBe(true);
    fx.clock.advance(1);
    await fx.until(() => c.closed, 'the deadline');
    expect(sessionCount()).toBe(0);
  });

  it('a socket silent for 45 s is terminated at 45,000 ms and not at 44,999', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    await join(c, ids[0]);
    fx.clock.advance(44_999);
    fx.tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(c.open).toBe(true);
    fx.clock.advance(1);
    await fx.until(() => c.closed, 'the silence rule');
    expect(sessionCount()).toBe(0);
    expect(fx.app.room.awakeById.size).toBe(1); // grace: the character is still awake
  });

  it('any binary frame restarts the 45 s clock', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    await join(c, ids[0]);
    fx.clock.advance(30_000);
    c.send({ type: 'HEARTBEAT' });
    await sync(c);
    fx.clock.advance(30_000);
    fx.tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(c.open).toBe(true);
  });
});

describe('tick framing', () => {
  it('three room frames between two ticks reach the client as one WebSocket frame, and an empty tick sends none', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    await join(c, ids[0]);
    await sync(c);
    const info = () => fx.app.net.inspect()[0];
    const base = c.frames.length;
    const sent = info().framesReceived;
    // No tick is fired here: the three PINGs are handled on arrival but nothing is written yet.
    for (const t of [11, 12, 13]) c.send({ type: 'PING', t });
    await fx.wait(() => info().framesReceived === sent + 3, 'three frames at the server');
    expect(info().pendingFrames).toBe(3);
    expect(c.frames.length).toBe(base);
    fx.tick();
    await fx.wait(() => c.frames.length > base, 'the frame');
    for (let i = 0; i < 5; i++) fx.tick();
    await sync(c);
    expect(c.frames[base].map((m) => (m as Of<'PONG'>).t)).toEqual([11, 12, 13]);
    // base + the three-PING frame + the frame of the sync PING: the five empty ticks sent nothing.
    expect(c.frames.length).toBe(base + 2);
    expect(info().pendingFrames).toBe(0);
  });
});

describe('transport behaviour end to end', () => {
  it('join, move, sleep, wake', async () => {
    const { client, ids } = await fx.player('Ada');
    const row = fx.app.store.getCharacter(ids[0])!;
    const c = await fx.connect(client);
    const welcome = await join(c, ids[0]);
    expect(welcome.tickRate).toBe(10);
    fx.clock.advance(2_000);
    fx.tick();
    const target = { x: row.x + 1, z: row.z };
    c.send({ type: 'MOVE', x: quantise(target.x), z: quantise(target.z), heading: 0, state: 1 });
    await sync(c);
    c.send({ type: 'SLEEP' });
    await fx.until(() => c.closed, 'the close');
    expect(find(c, 'BYE')).toEqual({ type: 'BYE', reason: ByeReason.asleep });
    expect(c.messages.at(-1)!.type).toBe('BYE');
    const asleep = fx.app.store.getCharacter(ids[0])!;
    expect(asleep.state).toBe(0);
    expect(asleep.x).toBeCloseTo(target.x, 0);

    const again = await fx.connect(client);
    const woke = await join(again, ids[0]);
    expect(quantise(asleep.x)).toBeCloseTo(woke.spawnX, -1);
    expect(fx.app.room.awakeById.size).toBe(1);
  });

  it('reload: a second HELLO is BYE(busy) while the first socket lives, a takeover once it is gone', async () => {
    const { client, ids } = await fx.player('Ada');
    const first = await fx.connect(client);
    await join(first, ids[0]);
    const second = await fx.connect(client);
    second.send({ type: 'HELLO', version: 1, characterId: ids[0] });
    await fx.until(() => second.closed, 'BYE(busy)');
    expect(find(second, 'BYE')).toEqual({ type: 'BYE', reason: ByeReason.busy });
    expect(first.open).toBe(true);

    first.ws.terminate();
    await fx.until(() => first.closed, 'the first socket to end');
    await fx.until(() => sessionCount() === 0, 'the session to end');
    const third = await fx.connect(client);
    const welcome = await join(third, ids[0]);
    expect(welcome.type).toBe('WELCOME');
    expect(fx.app.room.awakeById.size).toBe(1);
  });

  it('a full world answers BYE(full)', async () => {
    await fx.stop();
    fx = await startWs({ maxAwake: 1 });
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const ca = await fx.connect(a.client);
    await join(ca, a.ids[0]);
    const cb = await fx.connect(b.client);
    cb.send({ type: 'HELLO', version: 1, characterId: b.ids[0] });
    await fx.until(() => cb.closed, 'BYE(full)');
    expect(find(cb, 'BYE')).toEqual({ type: 'BYE', reason: ByeReason.full });
  });

  it("another player's character is BYE(unavailable)", async () => {
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const cb = await fx.connect(b.client);
    cb.send({ type: 'HELLO', version: 1, characterId: a.ids[0] });
    await fx.until(() => cb.closed, 'BYE(unavailable)');
    expect(find(cb, 'BYE')).toEqual({ type: 'BYE', reason: ByeReason.unavailable });
    expect(fx.app.store.getCharacter(a.ids[0])!.state).toBe(0);
  });
});

describe('shutdown', () => {
  it('sends BYE(restart), closes every socket, saves sleepers and closes the store', async () => {
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const ca = await fx.connect(a.client);
    const cb = await fx.connect(b.client);
    await join(ca, a.ids[0]);
    await join(cb, b.ids[0]);
    const store = fx.app.store;
    const rows = [a.ids[0], b.ids[0]];
    await fx.app.stop();
    await fx.wait(() => ca.closed && cb.closed, 'both sockets to close');
    for (const c of [ca, cb]) {
      expect(c.messages.at(-1)).toEqual({ type: 'BYE', reason: ByeReason.restart });
    }
    expect(() => store.getCharacter(rows[0])).toThrow();
  });

  it('stop does not wait for a reader that never answers the close: it ends within the grace', async () => {
    const a = await fx.player('Ada');
    const ca = await fx.connect(a.client);
    await join(ca, a.ids[0]);
    ca.socket.pause();
    const stopped = fx.app.stop().then(() => true);
    const outcome = await Promise.race([
      stopped,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 8_000)),
    ]);
    expect(outcome).toBe(true);
    expect(fx.app.server.listening).toBe(false);
  }, 15_000);
});
