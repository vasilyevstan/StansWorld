import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CharacterState } from '../store';
import { startPurgeJob } from '../expiry';
import { frame, hello, makeFixture, moveTo, resume, type Fixture } from './kit';

const TTL = 7 * 24 * 3_600_000;
const T0 = 1893456000000;

let fx: Fixture;
beforeEach(() => {
  fx = makeFixture();
});
afterEach(() => fx.close());

// Real time passes: both clocks move and the net layer calls advance with the monotonic reading.
function tick(ms: number): void {
  fx.clock.advance(ms);
  fx.room.advance(fx.clock.monotonic());
}
const bye = (reason: number) => ({ type: 'BYE', reason });

describe('idle sleep (120 s without activity)', () => {
  it('sleeps at exactly 120000 ms, not at 119999, with the exact messages and order', () => {
    const c = fx.character(1, 'Ann', 150, 300, 9);
    const { sink } = fx.join(1, c.id);
    tick(119_999);
    expect(fx.room.awakeCount).toBe(1);
    expect(sink.closed).toBe(0);
    expect(sink.types()).toEqual(['WELCOME']);

    tick(1);
    expect(sink.messages.slice(1)).toEqual([bye(0)]);
    expect(sink.events).toEqual(['send', 'send', 'close']);
    expect(sink.closed).toBe(1);
    expect(fx.room.awakeCount).toBe(0);
    const row = fx.store.getCharacter(c.id)!;
    expect(row).toMatchObject({ state: 0, x: 150, z: 300, heading: 9, lastActiveAt: T0 + 120_000 });
  });

  it('ACTIVE every 20 s keeps it awake; it sleeps 120 s after the last one (the 120 to 140 s window)', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    for (let i = 0; i < 9; i++) {
      tick(20_000);
      session.receive(frame({ type: 'ACTIVE' }));
    }
    expect(fx.room.awakeCount).toBe(1);
    // The last ACTIVE was 180 s after the wake.
    tick(119_999);
    expect(fx.room.awakeCount).toBe(1);
    tick(1);
    expect(fx.room.awakeCount).toBe(0);
    expect(sink.messages).toEqual([expect.objectContaining({ type: 'WELCOME' }), bye(0)]);
    expect(fx.store.getCharacter(c.id)!.lastActiveAt).toBe(T0 + 300_000);
  });

  it('a MOVE that changes position, heading or state is activity', () => {
    const changes = [moveTo(150.25, 300, 0, 0), moveTo(150, 300, 5, 0), moveTo(150, 300, 0, 1)];
    changes.forEach((move, i) => {
      const c = fx.character(10 + i, `P${i}`, 150, 300);
      const { session } = fx.join(10 + i, c.id);
      tick(100_000);
      session.receive(move);
      tick(119_999);
      expect(fx.room.awakeById.has(c.id), `change ${i}`).toBe(true);
      session.receive(frame({ type: 'SLEEP' }));
    });
  });

  it('HEARTBEAT, PING, an unchanged MOVE and a rejected edit are not activity', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    tick(100_000);
    session.receive(frame({ type: 'HEARTBEAT' }));
    session.receive(frame({ type: 'PING', t: 5 }));
    session.receive(moveTo(150, 300, 0, 0));
    session.receive(frame({ type: 'RENAME', name: '' }));
    session.receive(
      frame({
        type: 'APPEARANCE',
        code: Uint8Array.from({ length: 24 }, (_, i) => (i < 19 ? 255 : 0)),
      }),
    );
    expect(sink.messages.slice(1).map((m) => m.type)).toEqual(['PONG', 'REJECT', 'REJECT']);
    tick(19_999);
    expect(fx.room.awakeCount).toBe(1);
    tick(1);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('a CORRECT, a discarded MOVE, a resync that stands still and a dropped MOVE are not activity', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    session.receive(moveTo(160, 300, 0, 0));
    expect(sink.messages.at(-1)).toEqual({ type: 'CORRECT', x: 9600, z: 19200, heading: 0 });
    tick(1000);
    session.receive(moveTo(160, 300, 0, 0));
    expect(sink.messages).toHaveLength(2);
    tick(1000);
    session.receive(moveTo(150, 300, 0, 0));
    expect(sink.messages).toHaveLength(2);
    expect(fx.room.awakeById.get(c.id)!.validator.desynchronised).toBe(false);
    tick(117_999);
    expect(fx.room.awakeCount).toBe(1);
    tick(1);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('follows the monotonic clock: a wall-clock jump forward 10 days or back 1 hour changes nothing', () => {
    const a = fx.character(1, 'Ann');
    const b = fx.character(2, 'Bob');
    const one = fx.join(1, a.id);
    const two = fx.join(2, b.id);
    tick(60_000);
    fx.clock.set(fx.clock.now() + 10 * 24 * 3_600_000);
    tick(59_999);
    expect(fx.room.awakeCount).toBe(2);
    fx.clock.set(fx.clock.now() - 3_600_000);
    tick(1);
    expect(fx.room.awakeCount).toBe(0);
    expect(one.sink.closed + two.sink.closed).toBe(2);
    expect(fx.store.getCharacter(a.id)!.lastActiveAt).toBe(fx.clock.now());
  });
});

describe('other ways to sleep', () => {
  it('the SLEEP op sleeps at once: position saved, BYE(asleep), socket closed, slot freed', () => {
    const c = fx.character(1, 'Ann', 150, 300, 4);
    const { session, sink } = fx.join(1, c.id);
    fx.clock.advance(3000);
    session.receive(moveTo(150.25, 300, 6, 1));
    fx.clock.advance(1000);
    session.receive(frame({ type: 'SLEEP' }));
    expect(sink.messages.slice(1)).toEqual([bye(0)]);
    expect(sink.closed).toBe(1);
    expect(fx.room.awakeCount).toBe(0);
    expect(fx.store.getCharacter(c.id)).toMatchObject({
      state: 0,
      x: 150.25,
      z: 300,
      heading: 6,
      lastActiveAt: T0 + 4000,
    });
    const other = fx.join(2, fx.character(2, 'Bob').id);
    expect(other.sink.last('WELCOME').slot).toBe(0);
  });

  it('a socket that disappears leaves the character standing for 15 s, then it sleeps in place', () => {
    const c = fx.character(1, 'Ann', 150, 300, 3);
    const { session, sink } = fx.join(1, c.id);
    session.receive(moveTo(150.25, 300, 3, 0));
    sink.clear();
    tick(2000);
    session.disconnected();
    session.disconnected();
    expect(sink.closed).toBe(0);
    expect(fx.room.awakeById.get(c.id)!.session).toBeUndefined();
    tick(14_999);
    expect(fx.room.awakeCount).toBe(1);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.awake);
    tick(1);
    expect(fx.room.awakeCount).toBe(0);
    expect(sink.messages).toEqual([]);
    expect(fx.store.getCharacter(c.id)).toMatchObject({
      state: 0,
      x: 150.25,
      heading: 3,
      lastActiveAt: T0 + 17_000,
    });
  });

  it('a character in grace still holds its slot', () => {
    fx.close();
    fx = makeFixture({ room: { config: { maxAwake: 1 } } });
    const a = fx.join(1, fx.character(1, 'Ann').id);
    a.session.disconnected();
    const b = fx.join(2, fx.character(2, 'Bob').id);
    expect(b.sink.messages).toEqual([bye(2)]);
    tick(15_000);
    const again = fx.join(2, fx.store.listCharacters(new Uint8Array(32).fill(2))[0].id);
    expect(again.sink.types()).toEqual(['WELCOME']);
  });

  it('a session that never said HELLO and disconnects is just forgotten', () => {
    const a = fx.connect(1);
    a.session.disconnected();
    expect(a.session.state).toBe('closed');
    tick(10_000);
    expect(a.sink.messages).toEqual([]);
  });

  it('a sink that throws on send is treated as a disconnect', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.throwOnSend = true;
    session.receive(frame({ type: 'PING', t: 1 }));
    expect(session.state).toBe('closed');
    expect(fx.room.awakeById.get(c.id)!.session).toBeUndefined();
    tick(15_000);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('the 5 s desync kick: BYE(kicked) and sleep at 5000 ms, not at 4999', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    session.receive(moveTo(160, 300, 0, 1));
    expect(sink.last('CORRECT')).toEqual({ type: 'CORRECT', x: 9600, z: 19200, heading: 0 });
    tick(4999);
    expect(fx.room.awakeCount).toBe(1);
    tick(1);
    expect(fx.room.awakeCount).toBe(0);
    expect(sink.messages.slice(-1)).toEqual([bye(6)]);
    expect(sink.closed).toBe(1);
    expect(fx.store.getCharacter(c.id)).toMatchObject({
      state: 0,
      x: 150,
      lastActiveAt: T0 + 5000,
    });
  });

  it('a resync MOVE inside 5 s clears the desync, so there is no kick', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    session.receive(moveTo(160, 300, 0, 1));
    tick(4000);
    session.receive(moveTo(150, 300, 0, 1));
    tick(5000);
    expect(fx.room.awakeCount).toBe(1);
  });
});

describe('checkpoint every 5 s', () => {
  const raw = () => new DatabaseSync(fx.tmp.file('stansworld.sqlite'));

  it('writes only changed rows, exactly at 5000 ms, in one pass', () => {
    const moved = fx.character(1, 'Ann', 150, 300);
    const still = fx.character(2, 'Bob', 160, 300);
    const a = fx.join(1, moved.id);
    fx.join(2, still.id);
    a.session.receive(moveTo(150.25, 300, 2, 1));
    const db = raw();
    db.prepare('UPDATE characters SET x = 321.5 WHERE id = ?').run(still.id);
    tick(4999);
    expect(fx.store.getCharacter(moved.id)!.x).toBe(150);
    tick(1);
    expect(fx.store.getCharacter(moved.id)).toMatchObject({
      x: 150.25,
      heading: 2,
      state: 1,
      lastActiveAt: T0,
    });
    // The untouched row was not rewritten.
    expect(fx.store.getCharacter(still.id)!.x).toBe(321.5);
    // Nothing is dirty any more: a tampered value survives the next checkpoint.
    db.prepare('UPDATE characters SET x = 400 WHERE id = ?').run(moved.id);
    tick(5000);
    expect(fx.store.getCharacter(moved.id)!.x).toBe(400);
    db.close();
  });

  it('an accepted edit marks the row for the next checkpoint and moves last_active_at', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    tick(2000);
    session.receive(frame({ type: 'RENAME', name: 'Anna' }));
    expect(fx.store.getCharacter(c.id)).toMatchObject({ name: 'Anna', lastActiveAt: T0 + 2000 });
  });
});

describe('shutdown', () => {
  it('saves and sleeps every awake character, sends BYE(restart) and closes the sinks', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 160, 310, 5);
    const one = fx.join(1, a.id);
    const two = fx.join(2, b.id);
    const waiting = fx.connect(3);
    fx.clock.advance(1000);
    one.session.receive(moveTo(150.25, 300, 1, 1));
    fx.room.shutdown();
    for (const sink of [one.sink, two.sink]) {
      expect(sink.messages.slice(1)).toEqual([bye(3)]);
      expect(sink.closed).toBe(1);
    }
    expect(waiting.sink.messages).toEqual([bye(3)]);
    expect(waiting.sink.closed).toBe(1);
    expect(fx.store.getCharacter(a.id)).toMatchObject({
      state: 0,
      x: 150.25,
      lastActiveAt: T0 + 1000,
    });
    expect(fx.store.getCharacter(b.id)).toMatchObject({ state: 0, x: 160, z: 310, heading: 5 });
    expect(fx.room.awakeCount).toBe(0);

    const late = fx.connect(1);
    expect(late.sink.messages).toEqual([bye(3)]);
    expect(late.sink.closed).toBe(1);
    fx.room.shutdown();
  });
});

describe('boot and purge at room level', () => {
  it('a crash leaves characters asleep at their saved time, and the TTL keeps counting from it', () => {
    const c = fx.character(1, 'Ann');
    fx.join(1, c.id);
    fx.clock.advance(1000);
    fx.reopen();
    expect(fx.store.recoveredAtBoot).toBe(1);
    expect(fx.store.getCharacter(c.id)).toMatchObject({ state: 0, lastActiveAt: T0 });
    expect(fx.room.awakeCount).toBe(0);

    fx.clock.advance(TTL - 1000 - 1);
    const ok = fx.join(1, c.id);
    expect(ok.sink.types()).toEqual(['WELCOME']);
    ok.session.receive(frame({ type: 'SLEEP' }));
  });

  it('after a crash, the character is unavailable exactly at TTL after its saved time', () => {
    const c = fx.character(1, 'Ann');
    fx.join(1, c.id);
    fx.reopen();
    fx.clock.advance(TTL);
    const late = fx.join(1, c.id);
    expect(late.sink.messages).toEqual([bye(5)]);
  });

  it('the purge never removes awake characters, nor one woken an hour ago, and forgets only expired ones', () => {
    const awake = fx.character(1, 'Awake');
    const woken = fx.character(2, 'Woken');
    const old = fx.character(3, 'Old');
    fx.clock.advance(TTL - 3_600_000);
    fx.join(1, awake.id);
    const w = fx.join(2, woken.id);
    w.session.receive(frame({ type: 'SLEEP' }));
    fx.clock.advance(3_600_000);
    const forgotten: number[][] = [];
    const job = startPurgeJob({
      target: fx.store,
      clock: fx.clock,
      ttlMs: TTL,
      log: () => {},
      scheduler: { every: () => ({ stop() {} }) },
      onRemoved: (ids) => {
        forgotten.push(ids);
        fx.room.forget(ids);
      },
    });
    expect(forgotten).toEqual([[old.id]]);
    expect(fx.store.getCharacter(awake.id)).toBeDefined();
    expect(fx.store.getCharacter(woken.id)).toBeDefined();
    expect(fx.store.getCharacter(old.id)).toBeUndefined();
    expect(fx.room.awakeById.has(awake.id)).toBe(true);
    job.stop();
  });

  it('an expired character leaves the roster and cannot be woken', () => {
    const c = fx.character(1, 'Ann');
    fx.clock.advance(TTL);
    const attempt = fx.join(1, c.id);
    expect(attempt.sink.messages).toEqual([bye(5)]);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('forget tells the listener which ids went and ignores awake ones', () => {
    const seen: (readonly number[])[] = [];
    fx.close();
    fx = makeFixture({ room: { listener: { onForget: (ids) => seen.push(ids) } } });
    const c = fx.character(1, 'Ann');
    fx.join(1, c.id);
    fx.room.forget([c.id, 999]);
    expect(seen).toEqual([[999]]);
    expect(fx.logs.some((l) => l.includes('ignored awake ids'))).toBe(true);
    expect(() => fx.room.forget([0])).toThrow(/is not an integer/);
    expect(() => fx.room.forget([1.5])).toThrow(/is not an integer/);
    expect(() => fx.room.forget('5' as unknown as number[])).toThrow(/character ids/);
  });
});

describe('listener seams', () => {
  it('fires onAttach after WELCOME is queued and onSleep while the slot is still held', () => {
    const log: string[] = [];
    fx.close();
    fx = makeFixture({
      room: {
        listener: {
          onAttach: (_c, session, kind) =>
            log.push(`attach ${kind} ${session.queued.map((m) => m.type).join(',')}`),
          onSleep: (c) => log.push(`sleep held=${fx.room.awakeById.has(c.id)}`),
          onMove: () => log.push('move'),
          onProfile: (_c, revision) => log.push(`profile ${revision}`),
        },
      },
    });
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    session.receive(moveTo(150.25, 300, 0, 1));
    session.receive(frame({ type: 'RENAME', name: 'Anna' }));
    session.disconnected();
    const again = fx.connect(1);
    again.session.receive(resume(c.id));
    again.session.receive(frame({ type: 'SLEEP' }));
    const cells = Array(25).fill('CELL').join(',');
    expect(log).toEqual([
      `attach wake WELCOME,${cells}`,
      'move',
      'profile 2',
      `attach takeover WELCOME,${cells}`,
      'sleep held=true',
    ]);
    expect(fx.room.awakeById.has(c.id)).toBe(false);
  });

  it('hands out the lowest free slot', () => {
    const ids = [1, 2, 3].map((p) => fx.character(p, `P${p}`).id);
    const a = fx.join(1, ids[0]);
    fx.join(2, ids[1]);
    a.session.receive(frame({ type: 'SLEEP' }));
    const c = fx.join(3, ids[2]);
    expect(c.sink.last('WELCOME').slot).toBe(0);
    expect(fx.room.awakeById.get(ids[1])!.slot).toBe(1);
  });
});

describe('outside input to the room', () => {
  it('advance refuses NaN, Infinity, negative and unsafe times with a typed error', () => {
    for (const bad of [NaN, Infinity, -Infinity, -1, 2 ** 60, '5', undefined, null]) {
      expect(() => fx.room.advance(bad as number), String(bad)).toThrow(/finite time/);
    }
  });

  it('a backwards advance is no time passing: it neither sleeps nor rewinds', () => {
    const c = fx.character(1, 'Ann');
    fx.join(1, c.id);
    fx.room.advance(119_999);
    fx.room.advance(5);
    fx.room.advance(0);
    expect(fx.room.awakeCount).toBe(1);
    fx.room.advance(120_000);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('after a backwards advance activity is still stamped with the high-water time', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    fx.room.advance(100_000);
    fx.room.advance(0);
    session.receive(moveTo(150.25, 300, 0, 1));
    fx.room.advance(219_999);
    expect(fx.room.awakeCount).toBe(1);
    fx.room.advance(220_000);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('an accepted RENAME restarts the 120 s idle timer', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    fx.room.advance(100_000);
    session.receive(frame({ type: 'RENAME', name: 'Anna' }));
    fx.room.advance(219_999);
    expect(fx.room.awakeCount).toBe(1);
    fx.room.advance(220_000);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('a wall clock that steps backwards never lowers the saved last_active_at of an awake character', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    const woke = fx.store.getCharacter(c.id)!.lastActiveAt;
    fx.clock.set(woke - 3_600_000);
    session.receive(moveTo(150.25, 300, 0, 1));
    fx.room.advance(5_000);
    expect(fx.store.getCharacter(c.id)!.lastActiveAt).toBe(woke);
  });

  it('a huge forward jump sleeps everything once and does not throw', () => {
    const c = fx.character(1, 'Ann');
    fx.join(1, c.id);
    fx.room.advance(Number.MAX_SAFE_INTEGER);
    expect(fx.room.awakeCount).toBe(0);
    expect(fx.store.getCharacter(c.id)!.state).toBe(0);
  });

  it('refuses a malformed player id or sink', () => {
    const sink = { send() {}, close() {} };
    expect(() => fx.room.connect(new Uint8Array(31), sink)).toThrow(/32-byte/);
    expect(() => fx.room.connect('x'.repeat(32) as unknown as Uint8Array, sink)).toThrow(/32-byte/);
    expect(() => fx.room.connect(new Uint8Array(32), {} as never)).toThrow(/send and close/);
  });

  it('inherited names never match a lookup', () => {
    for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      expect(fx.room.awakeByPlayer.get(name)).toBeUndefined();
      expect(fx.room.awakeByPlayer.has(name)).toBe(false);
    }
  });

  it('a HELLO for an id beyond the database range is unavailable, never an error', () => {
    const a = fx.connect(1);
    a.session.receive(hello(268435455));
    expect(a.sink.messages).toEqual([bye(5)]);
  });
});
