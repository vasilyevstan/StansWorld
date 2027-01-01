import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { quantise, type ServerMessage } from '@stansworld/protocol';
import { startWs, type WsClient, type WsFixture } from './ws-harness';

let fx: WsFixture;
beforeEach(async () => {
  fx = await startWs();
});
afterEach(async () => {
  await fx.stop();
});

type Of<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;
const SOFT = 16 * 1024;
const HARD = 256 * 1024;

async function join(c: WsClient, characterId: number) {
  c.send({ type: 'HELLO', version: 1, characterId });
  await fx.until(() => c.messages.some((m) => m.type === 'WELCOME'), 'WELCOME');
}

// A stalled reader: its TCP socket stops reading, and it keeps asking for PONGs until the server's
// own buffer for it (bufferedAmount, as the net layer reports it) passes `limit`.
async function stall(c: WsClient, info: () => { bufferedAmount: number }, limit: number) {
  c.socket.pause();
  const ping = Array.from({ length: 51 }, (_, i) => ({ type: 'PING' as const, t: i + 1 }));
  const until = Date.now() + 30_000;
  while (info().bufferedAmount <= limit) {
    if (Date.now() > until) throw new Error('the server buffer never filled');
    c.send(...ping);
    fx.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe('a reader that stalls', () => {
  it('has its positions held as dirty slots above 16 KiB and gets lifecycle first, then the latest positions', async () => {
    const a = await fx.player('Stalled');
    const b = await fx.player('Mover');
    const ca = await fx.connect(a.client);
    const cb = await fx.connect(b.client);
    await join(ca, a.ids[0]);
    await join(cb, b.ids[0]);
    await fx.until(() => ca.messages.some((m) => m.type === 'ENTER'), 'B is announced to A');
    const enter = ca.messages.find((m) => m.type === 'ENTER') as Of<'ENTER'>;
    const infoA = () => fx.app.net.inspect().find((s) => s.owner === a.ids[0])!;
    await stall(ca, infoA, SOFT);
    expect(infoA().dirtySlots).toEqual([]);

    const start = ca.messages.length;
    let x = enter.x;
    for (let i = 0; i < 3; i++) {
      fx.clock.advance(1_000);
      x += 1;
      cb.send({ type: 'MOVE', x: quantise(x), z: quantise(enter.z), heading: 0, state: 1 });
      await fx.wait(() => fx.app.net.inspect().length >= 2, 'both sockets');
      fx.tick();
    }
    await fx.until(() => infoA().dirtySlots.includes(enter.slot), 'the slot to be held as dirty');
    expect(infoA().dirtySlots).toEqual([enter.slot]);
    const frozen = ca.messages.length;

    ca.socket.resume();
    await fx.until(
      () => ca.messages.slice(frozen).some((m) => m.type === 'UPDATE'),
      'the positions',
    );
    const after = ca.messages.slice(start);
    const firstUpdate = after.findIndex((m) => m.type === 'UPDATE');
    const lastPong = after.map((m) => m.type).lastIndexOf('PONG');
    expect(lastPong).toBeLessThan(firstUpdate);
    const updates = after.filter((m) => m.type === 'UPDATE') as Of<'UPDATE'>[];
    const moves = updates.flatMap((u) => u.movers).filter((m) => m.slot === enter.slot);
    expect(moves).toHaveLength(1);
    expect(moves[0].x).toBe(quantise(x));
    expect(infoA().dirtySlots).toEqual([]);
  });

  it('is cut off when more than 256 KiB is pending for it, as a disconnect', async () => {
    const a = await fx.player('Stalled');
    const ca = await fx.connect(a.client);
    await join(ca, a.ids[0]);
    const infoA = () => fx.app.net.inspect().find((s) => s.owner === a.ids[0])!;
    ca.socket.pause();
    const ping = Array.from({ length: 51 }, (_, i) => ({ type: 'PING' as const, t: i + 1 }));
    const until = Date.now() + 30_000;
    let sawHeld = false;
    while (fx.app.room.registeredSessions.size > 0) {
      if (Date.now() > until) throw new Error('the socket was never cut');
      if (infoA()) {
        sawHeld ||= infoA().bufferedAmount + infoA().retainedBytes > SOFT;
        expect(infoA().bufferedAmount + infoA().retainedBytes).toBeLessThanOrEqual(HARD + 70_000);
      }
      ca.send(...ping);
      fx.tick();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(sawHeld).toBe(true);
    expect(fx.app.net.inspect().filter((s) => s.owner === a.ids[0])).toEqual([]);
  });
});
