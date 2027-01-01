import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dequantise, quantise, type ServerMessage } from '@stansworld/protocol';
import { startWs, type WsClient, type WsFixture } from './ws-harness';

let fx: WsFixture;
beforeEach(async () => {
  fx = await startWs();
});
afterEach(async () => {
  vi.useRealTimers();
  await fx.stop();
});

type Of<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;
const SOFT = 16 * 1024;
const HARD = 256 * 1024;

async function join(c: WsClient, characterId: number) {
  c.send({ type: 'HELLO', version: 1, characterId });
  await fx.until(() => c.messages.some((m) => m.type === 'WELCOME'), 'WELCOME');
}

type Info = () => { bufferedAmount: number; framesReceived: number } | undefined;

// One round of load: many client frames of PINGs (each earns a PONG), processed by the server
// before the tick, so that one tick owes the stalled reader a large frame. Kernel socket buffers
// differ between systems, so the rounds are large rather than few.
async function pump(c: WsClient, info: Info) {
  const ping = Array.from({ length: 51 }, (_, i) => ({ type: 'PING' as const, t: i + 1 }));
  const target = (info()?.framesReceived ?? 0) + 100;
  for (let i = 0; i < 100; i++) c.send(...ping);
  await fx.wait(() => (info()?.framesReceived ?? target) >= target, 'the PINGs at the server');
  fx.tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// A stalled reader: its TCP socket stops reading, and it keeps asking for PONGs until the server's
// own buffer for it (bufferedAmount, as the net layer reports it) passes `limit`.
async function stall(c: WsClient, info: Info, limit: number) {
  c.socket.pause();
  const until = Date.now() + 40_000;
  while ((info()?.bufferedAmount ?? 0) <= limit) {
    if (Date.now() > until) throw new Error('the server buffer never filled');
    await pump(c, info);
  }
}

describe('a reader that stalls', { timeout: 90_000 }, () => {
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
    let x = dequantise(enter.x);
    for (let i = 0; i < 3; i++) {
      fx.clock.advance(1_000);
      x += 1;
      const infoB = () => fx.app.net.inspect().find((s) => s.owner === b.ids[0])!;
      const seen = infoB().framesReceived;
      cb.send({ type: 'MOVE', x: quantise(x), z: enter.z, heading: 0, state: 1 });
      await fx.wait(() => infoB().framesReceived === seen + 1, 'the MOVE at the server');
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
    const until = Date.now() + 40_000;
    let sawHeld = false;
    while (fx.app.room.registeredSessions.size > 0) {
      if (Date.now() > until) throw new Error('the socket was never cut');
      if (infoA()) {
        sawHeld ||= infoA().bufferedAmount + infoA().retainedBytes > SOFT;
        expect(infoA().bufferedAmount + infoA().retainedBytes).toBeLessThanOrEqual(HARD + 70_000);
      }
      await pump(ca, infoA);
    }
    expect(sawHeld).toBe(true);
    expect(fx.app.net.inspect().filter((s) => s.owner === a.ids[0])).toEqual([]);
  });

  it('an oversize client frame on a backed-up socket still ends with close code 1009, not 1006', async () => {
    const a = await fx.player('Stalled');
    const ca = await fx.connect(a.client);
    await join(ca, a.ids[0]);
    const infoA = () => fx.app.net.inspect().find((s) => s.owner === a.ids[0])!;
    await stall(ca, infoA, SOFT);
    const session = [...fx.app.room.registeredSessions][0];
    const disconnected = vi.spyOn(session, 'disconnected');
    ca.sendRaw(new Uint8Array(257));
    await fx.wait(() => fx.logs.some((l) => l.includes('socket error')), 'the server to refuse it');
    // The room hears of it at once, while the client still has not read a byte.
    await fx.wait(() => fx.app.room.registeredSessions.size === 0, 'the session to end');
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(ca.closed).toBe(false);
    ca.socket.resume();
    await fx.wait(() => ca.closed, 'the close');
    expect(ca.closeCode).toBe(1009);
    await fx.wait(() => fx.app.net.inspect().length === 0, 'the entry to go');
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it('a text frame on a backed-up socket ends the session at once, before the client reads, then closes with 1003', async () => {
    const a = await fx.player('Stalled');
    const ca = await fx.connect(a.client);
    await join(ca, a.ids[0]);
    const infoA = () => fx.app.net.inspect().find((s) => s.owner === a.ids[0])!;
    await stall(ca, infoA, SOFT);
    const session = [...fx.app.room.registeredSessions][0];
    const disconnected = vi.spyOn(session, 'disconnected');
    ca.sendRaw('hello');
    await fx.wait(() => fx.app.room.registeredSessions.size === 0, 'the session to end');
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(ca.closed).toBe(false);
    ca.socket.resume();
    await fx.wait(() => ca.closed, 'the close');
    expect(ca.closeCode).toBe(1003);
  });

  it('an oversize frame on a backed-up socket whose client never reads is cut at 2,000 ms, not before', async () => {
    const a = await fx.player('Stalled');
    const ca = await fx.connect(a.client);
    await join(ca, a.ids[0]);
    const infoA = () => fx.app.net.inspect().find((s) => s.owner === a.ids[0])!;
    await stall(ca, infoA, SOFT);
    // Installed before the frame, so the fallback armed at the error is a fake timer.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    ca.sendRaw(new Uint8Array(257));
    await fx.wait(() => fx.logs.some((l) => l.includes('socket error')), 'the server to refuse it');
    vi.advanceTimersByTime(1_999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fx.app.net.inspect()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await fx.wait(() => fx.app.net.inspect().length === 0, 'the socket to be cut');
  });
});
