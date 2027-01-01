import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProtocolError, RejectReason, type ServerMessage } from '@stansworld/protocol';
import { CharacterState } from '../store';
import { ClockError } from './errors';
import { frame, hello, makeFixture, moveTo, resume, type Fixture } from './kit';

const TTL = 7 * 24 * 3_600_000;
const T0 = 1893456000000;

let fx: Fixture;
beforeEach(() => {
  fx = makeFixture();
});
afterEach(() => fx.close());

const bye = (reason: number): ServerMessage => ({ type: 'BYE', reason });
const SLEEP = frame({ type: 'SLEEP' });
const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => fx.store.getCharacter(i + 1)).map((r) =>
    r ? { ...r, playerId: Array.from(r.playerId), appearance: Array.from(r.appearance) } : r,
  );
const snapshot = (n: number) =>
  JSON.stringify({
    rows: rows(n),
    awake: [...fx.room.awakeById.keys()],
    slots: Array.from({ length: 4 }, (_, s) => fx.room.slotOccupant(s)?.id ?? null),
  });
const openSecondConnection = () => new DatabaseSync(fx.tmp.file('stansworld.sqlite'));

describe('F1 commit, then notify: a sink that re-enters the room cannot corrupt it', () => {
  it('a wake requested from inside the BYE delivery of a sleep is applied after it, in full', () => {
    const a = fx.character(3, 'A');
    const b = fx.character(3, 'B');
    const old = fx.join(3, a.id);
    let fresh: ReturnType<Fixture['join']> | undefined;
    old.sink.onSend = (messages) => {
      if (messages.some((m) => m.type === 'BYE')) fresh = fx.join(3, b.id);
    };
    old.session.receive(SLEEP);

    expect(fresh).toBeDefined();
    expect(fx.store.getCharacter(a.id)!.state).toBe(CharacterState.asleep);
    expect(fx.store.getCharacter(b.id)!.state).toBe(CharacterState.awake);
    expect([...fx.room.awakeById.keys()]).toEqual([b.id]);
    expect(fx.room.slotOccupant(0)?.id).toBe(b.id);
    expect(fx.room.awakeByPlayer.get(fx.room.slotOccupant(0)!.playerKey)?.id).toBe(b.id);
    expect(fresh!.sink.types()).toEqual(['WELCOME']);
    expect(fresh!.sink.closed).toBe(0);

    fx.room.advance(0);
    fx.room.shutdown();
    expect(fresh!.sink.messages.at(-1)).toEqual(bye(3));
    expect(fresh!.sink.closed).toBe(1);
    expect(fx.store.getCharacter(b.id)!.state).toBe(CharacterState.asleep);
  });

  it('a HELLO re-sent from inside the delivery of BYE(version) is ignored: the session is terminal', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.connect(1);
    sink.onSend = () => session.receive(hello(c.id));
    session.receive(hello(c.id, 2));
    expect(sink.messages).toEqual([bye(4)]);
    expect(sink.closed).toBe(1);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('a quiet close discards what was queued: no stale WELCOME is ever delivered', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.connect(1);
    session.receive(
      frame(
        { type: 'HELLO', version: 1, characterId: c.id },
        { type: 'HELLO', version: 1, characterId: c.id },
      ),
    );
    expect(session.queued).toEqual([]);
    expect(sink.messages).toEqual([]);
    expect(sink.closed).toBe(1);
    expect(fx.room.awakeById.get(c.id)?.session).toBeUndefined();
  });

  it('sink.close re-entering while a takeover is delivered cannot disturb the awake record', () => {
    const c = fx.character(1, 'Ann');
    const first = fx.join(1, c.id);
    first.session.disconnected();
    first.sink.clear();
    let reentered = false;
    const second = fx.connect(1);
    second.sink.onSend = () => {
      if (!reentered) {
        reentered = true;
        first.session.receive(SLEEP);
      }
    };
    second.session.receive(resume(c.id));
    expect(second.sink.types()).toEqual(['WELCOME']);
    expect(fx.room.awakeById.get(c.id)?.session).toBe(second.session);
    expect(first.sink.messages).toEqual([]);
  });
});

describe('F2 deadlines are applied on entry, with the same predicate advance uses', () => {
  it('HELLO at 4999 ms works, at 5000 ms closes with no reply, with no advance in between', () => {
    const c = fx.character(1, 'Ann');
    const ok = fx.connect(1);
    fx.clock.advance(4_999);
    ok.session.receive(hello(c.id));
    expect(ok.sink.types()).toEqual(['WELCOME']);

    const d = fx.character(2, 'Bob');
    const late = fx.connect(2);
    fx.clock.advance(5_000);
    late.session.receive(hello(d.id));
    expect(late.sink.messages).toEqual([]);
    expect(late.sink.closed).toBe(1);
    expect(fx.store.getCharacter(d.id)!.state).toBe(CharacterState.asleep);
  });

  it('ACTIVE at 120000 ms is too late (sleep first, frame ignored); at 119999 ms it resets the timer', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    fx.clock.advance(119_999);
    session.receive(frame({ type: 'ACTIVE' }));
    expect(sink.types()).toEqual(['WELCOME']);
    fx.clock.advance(1);
    session.receive(frame({ type: 'ACTIVE' }));
    expect(sink.types()).toEqual(['WELCOME']);
    fx.clock.advance(119_999);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeCount).toBe(1);

    const d = fx.character(2, 'Bob');
    const two = fx.join(2, d.id);
    fx.clock.advance(120_000);
    two.session.receive(frame({ type: 'ACTIVE' }));
    expect(two.sink.types()).toEqual(['WELCOME', 'BYE']);
    expect(two.sink.last('BYE')).toEqual(bye(0));
    expect(two.sink.closed).toBe(1);
    expect(fx.store.getCharacter(d.id)!.state).toBe(CharacterState.asleep);
  });

  it('a MOVE at 120000 ms is ignored too: the character sleeps where it lay', () => {
    const c = fx.character(1, 'Ann', 150, 300);
    const { session, sink } = fx.join(1, c.id);
    fx.clock.advance(120_000);
    session.receive(moveTo(150.25, 300, 0, 1));
    expect(sink.types()).toEqual(['WELCOME', 'BYE']);
    expect(fx.store.getCharacter(c.id)!.x).toBe(150);
  });

  it('disconnected() at the idle boundary sleeps at once instead of starting a grace', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    fx.clock.advance(120_000);
    session.disconnected();
    expect(fx.room.awakeCount).toBe(0);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
  });
});

describe('F3 the grace is the only deadline of a character without a socket', () => {
  it('a disconnect at 119999 ms keeps the character to 134999 ms; RESUME at 120000 ms works', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    fx.clock.advance(119_999);
    session.disconnected();
    fx.clock.advance(1);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeCount).toBe(1);
    const back = fx.connect(1);
    back.session.receive(resume(c.id));
    expect(back.sink.types()).toEqual(['WELCOME']);

    const d = fx.character(2, 'Bob');
    const a = fx.join(2, d.id);
    fx.clock.advance(119_999);
    a.session.disconnected();
    fx.clock.advance(14_999);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeById.has(d.id)).toBe(true);
    fx.clock.advance(1);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeById.has(d.id)).toBe(false);
  });

  it('RESUME after the idle time has passed: WELCOME now, BYE(asleep) at the next settle, activity not reset', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    fx.clock.advance(110_000);
    session.disconnected();
    fx.clock.advance(11_000);
    const back = fx.connect(1);
    back.session.receive(resume(c.id));
    expect(back.sink.messages).toEqual([expect.objectContaining({ type: 'WELCOME' })]);
    fx.room.advance(fx.clock.monotonic());
    expect(back.sink.messages.map((m) => m.type)).toEqual(['WELCOME', 'BYE']);
    expect(back.sink.messages[1]).toEqual(bye(0));
    expect(back.sink.closed).toBe(1);
    const row = fx.store.getCharacter(c.id)!;
    expect(row.state).toBe(CharacterState.asleep);
    expect(row.lastActiveAt).toBe(T0 + 121_000);
  });
});

describe('F4 a wake is one transaction, published only after it commits', () => {
  function graceCharacter(player: number, name: string) {
    const c = fx.character(player, name);
    const { session } = fx.join(player, c.id);
    session.disconnected();
    return c;
  }

  it('a target expired at the sample is BYE(unavailable) and leaves the grace character untouched', () => {
    const target = fx.character(1, 'Old');
    const other = graceCharacter(1, 'Grace');
    fx.clock.set(T0 + TTL);
    expect(fx.room.awakeById.has(other.id)).toBe(true);
    const before = JSON.stringify(fx.store.getCharacter(other.id));
    const c = fx.connect(1);
    c.session.receive(hello(target.id));
    expect(c.sink.messages).toEqual([bye(5)]);
    expect(JSON.stringify(fx.store.getCharacter(other.id))).toBe(before);
    expect(fx.room.awakeById.has(other.id)).toBe(true);
  });

  it('reads the wall clock once: a clock that moves on between reads cannot split the operation', () => {
    const target = fx.character(1, 'Edge');
    const other = graceCharacter(1, 'Grace');
    const c = fx.connect(1);
    fx.clock.set(T0 + TTL - 1);
    fx.clock.autoStepWall(1);
    c.session.receive(hello(target.id));
    fx.clock.autoStepWall(0);
    const welcome = c.sink.last('WELCOME');
    const row = fx.store.getCharacter(target.id)!;
    expect(welcome.serverTime).toBe(T0 + TTL - 1);
    expect(row.lastActiveAt).toBe(T0 + TTL - 1);
    expect(fx.store.getCharacter(other.id)!.state).toBe(CharacterState.asleep);
    expect(fx.store.getCharacter(other.id)!.lastActiveAt).toBe(T0 + TTL - 1);
  });

  it('a SQLite abort in the wake leaves the target asleep and the grace character untouched', () => {
    const target = fx.character(1, 'Target');
    const other = graceCharacter(1, 'Grace');
    const db = openSecondConnection();
    db.exec(
      `CREATE TRIGGER no_wake BEFORE UPDATE OF state ON characters WHEN NEW.id = ${target.id} AND NEW.state = 1
       BEGIN SELECT RAISE(ABORT, 'disk says no'); END`,
    );
    db.close();
    const before = JSON.stringify(fx.store.getCharacter(other.id));
    const c = fx.connect(1);
    c.session.receive(hello(target.id));
    expect(c.sink.messages).toEqual([bye(5)]);
    expect(c.sink.closed).toBe(1);
    expect(fx.store.getCharacter(target.id)!.state).toBe(CharacterState.asleep);
    expect(JSON.stringify(fx.store.getCharacter(other.id))).toBe(before);
    expect([...fx.room.awakeById.keys()]).toEqual([other.id]);
    expect(fx.room.slotOccupant(0)?.id).toBe(other.id);
  });

  it('a SQLite abort while saving the relocated wake spot leaves the room as it was', () => {
    const c = fx.character(1, 'Blocked', 100, 300, 0);
    const db = openSecondConnection();
    db.exec(
      `CREATE TRIGGER no_move BEFORE UPDATE OF x ON characters WHEN NEW.id = ${c.id} AND NEW.state = 1
       BEGIN SELECT RAISE(ABORT, 'disk says no'); END`,
    );
    db.close();
    const s = fx.connect(1);
    s.session.receive(hello(c.id));
    expect(s.sink.messages).toEqual([bye(5)]);
    expect(s.sink.closed).toBe(1);
    const row = fx.store.getCharacter(c.id)!;
    expect(row.state).toBe(CharacterState.asleep);
    expect(row.x).toBe(100);
    expect(fx.room.awakeCount).toBe(0);
    expect(fx.room.slotOccupant(0)).toBeUndefined();
  });

  it('wakes a blocked character at the literal nearest walkable spot (99, 297)', () => {
    const c = fx.character(1, 'Blocked', 100, 300, 0);
    const s = fx.join(1, c.id);
    const row = fx.store.getCharacter(c.id)!;
    expect({ x: row.x, z: row.z }).toEqual({ x: 99, z: 297 });
    const welcome = s.sink.last('WELCOME');
    expect({ x: welcome.spawnX, z: welcome.spawnZ }).toEqual({ x: 99 * 64, z: 297 * 64 });
  });
});

describe('F5/F6 one validated clock sample per operation', () => {
  const badWall = [NaN, Infinity, -Infinity, -1, 1.5, 2 ** 48, 2 ** 60];
  const badMono = [NaN, Infinity, -Infinity, -1, 2 ** 60];

  it.each(badWall)(
    'connect, receive and advance refuse a wall clock of %s and change nothing',
    (bad) => {
      const c = fx.character(1, 'Ann');
      const d = fx.character(2, 'Bob');
      const { session, sink } = fx.join(1, c.id);
      const before = snapshot(2);
      fx.clock.forceWall(bad);
      expect(() => fx.connect(3)).toThrow(ClockError);
      expect(() => session.receive(moveTo(150.25, 300, 0, 1))).toThrow(ClockError);
      expect(() => session.receive(frame({ type: 'PING', t: 7 }))).toThrow(ClockError);
      expect(() => fx.room.advance(5_000)).toThrow(ClockError);
      fx.clock.forceWall(undefined);
      expect(snapshot(2)).toBe(before);
      expect(sink.types()).toEqual(['WELCOME']);

      const late = fx.connect(2);
      fx.clock.forceWall(bad);
      expect(() => late.session.receive(hello(d.id))).toThrow(ClockError);
      fx.clock.forceWall(undefined);
      expect(fx.store.getCharacter(d.id)!.state).toBe(CharacterState.asleep);
      late.session.receive(hello(d.id));
      expect(late.sink.types()).toEqual(['WELCOME']);

      session.receive(moveTo(150.25, 300, 0, 1));
      expect(fx.room.awakeById.get(c.id)!.validator.authority.x).toBe(9616);
    },
  );

  it.each(badMono)(
    'connect, receive and advance refuse a monotonic clock of %s and change nothing',
    (bad) => {
      const c = fx.character(1, 'Ann', 150, 300);
      const { session, sink } = fx.join(1, c.id);
      const before = snapshot(1);
      fx.clock.forceMonotonic(bad);
      expect(() => fx.connect(3)).toThrow(ClockError);
      expect(() => session.receive(moveTo(150.25, 300, 0, 1))).toThrow(ClockError);
      expect(() => fx.room.advance(5_000)).toThrow(ClockError);
      fx.clock.forceMonotonic(undefined);
      expect(snapshot(1)).toBe(before);
      expect(sink.types()).toEqual(['WELCOME']);
      // The move bucket and the validator are intact: a valid 0.25 m step is accepted.
      session.receive(moveTo(150.25, 300, 0, 1));
      expect(fx.room.awakeById.get(c.id)!.validator.authority.x).toBe(9616);
      expect(sink.types()).toEqual(['WELCOME']);
    },
  );

  it('advance refuses a bad argument with the same typed error', () => {
    for (const bad of [NaN, Infinity, -1, 2 ** 60]) {
      expect(() => fx.room.advance(bad)).toThrow(ClockError);
    }
  });

  it('disconnected() and shutdown() never throw on a bad clock and keep their work', () => {
    const c = fx.character(1, 'Ann');
    const d = fx.character(2, 'Bob');
    const a = fx.join(1, c.id);
    const b = fx.join(2, d.id);
    fx.room.advance(1_000);
    fx.clock.forceMonotonic(NaN);
    fx.clock.forceWall(NaN);
    expect(() => a.session.disconnected()).not.toThrow();
    fx.clock.forceMonotonic(undefined);
    fx.clock.forceWall(undefined);
    fx.room.advance(15_999);
    expect(fx.room.awakeById.has(c.id)).toBe(true);
    fx.room.advance(16_000);
    expect(fx.room.awakeById.has(c.id)).toBe(false);

    fx.clock.forceWall(Infinity);
    fx.clock.forceMonotonic(-5);
    expect(() => fx.room.shutdown()).not.toThrow();
    fx.clock.forceWall(undefined);
    fx.clock.forceMonotonic(undefined);
    const row = fx.store.getCharacter(d.id)!;
    expect(row.state).toBe(CharacterState.asleep);
    expect(Number.isInteger(row.lastActiveAt)).toBe(true);
    expect(row.lastActiveAt).toBe(T0);
    expect(b.sink.messages.at(-1)).toEqual(bye(3));
  });

  it('never persists a non-integer or out-of-range time', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    for (const bad of [NaN, Infinity, -1, 1.5, 2 ** 48]) {
      fx.clock.forceWall(bad);
      expect(() => session.receive(SLEEP)).toThrow(ClockError);
    }
    fx.clock.forceWall(undefined);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.awake);
    expect(Number.isInteger(fx.store.getCharacter(c.id)!.lastActiveAt)).toBe(true);
  });
});

describe('F7 every sink failure is caught in one place', () => {
  it('a ProtocolError thrown by sink.send is a disconnect, not an escape', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.throwOnSend = new ProtocolError('bad_value', 'from the sink');
    expect(() => session.receive(frame({ type: 'PING', t: 1 }))).not.toThrow();
    expect(fx.room.awakeById.get(c.id)!.session).toBeUndefined();
    expect(fx.room.awakeCount).toBe(1);
    fx.room.advance(14_999);
    expect(fx.room.awakeCount).toBe(1);
    fx.room.advance(15_000);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('a ProtocolError thrown by sink.close never escapes receive, advance or shutdown', () => {
    const c = fx.character(1, 'Ann');
    const a = fx.join(1, c.id);
    a.sink.throwOnClose = new ProtocolError('bad_value', 'from close');
    expect(() => a.session.receive(SLEEP)).not.toThrow();
    const d = fx.character(2, 'Bob');
    const b = fx.join(2, d.id);
    b.sink.throwOnClose = new ProtocolError('bad_value', 'from close');
    expect(() => fx.room.shutdown()).not.toThrow();
    expect(fx.store.getCharacter(d.id)!.state).toBe(CharacterState.asleep);
  });

  it('a sink that throws during advance does not stop the other sessions being served', () => {
    const c = fx.character(1, 'Ann');
    const d = fx.character(2, 'Bob');
    const a = fx.join(1, c.id);
    const b = fx.join(2, d.id);
    a.sink.throwOnSend = new ProtocolError('bad_value', 'from the sink');
    a.session.receive(frame({ type: 'PING', t: 1 }));
    b.session.receive(frame({ type: 'PING', t: 2 }));
    expect(b.sink.types()).toEqual(['WELCOME', 'PONG']);
  });
});

describe('F10 forget validates the ids it forwards', () => {
  it.each([0, 268_435_456, 2 ** 53, 1.5, NaN, -1])('rejects %s with a RangeError', (bad) => {
    const seen: number[][] = [];
    fx.close();
    fx = makeFixture({ room: { listener: { onForget: (ids) => seen.push([...ids]) } } });
    expect(() => fx.room.forget([bad])).toThrow(RangeError);
    expect(seen).toEqual([]);
  });

  it('forwards the boundary ids 1 and 268435455', () => {
    const seen: number[][] = [];
    fx.close();
    fx = makeFixture({ room: { listener: { onForget: (ids) => seen.push([...ids]) } } });
    fx.room.forget([1, 268_435_455]);
    expect(seen).toEqual([[1, 268_435_455]]);
  });
});

describe('survivors of the first review', () => {
  it('S10 the slot is still physically held while onSleep runs', () => {
    const seen: (number | undefined)[] = [];
    fx.close();
    fx = makeFixture({
      room: { listener: { onSleep: (c) => seen.push(fx.room.slotOccupant(c.slot)?.id) } },
    });
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    session.receive(SLEEP);
    expect(seen).toEqual([c.id]);
    expect(fx.room.slotOccupant(0)).toBeUndefined();
  });

  it('S11 an edit whose revision bump fails is rolled back entirely', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    const db = openSecondConnection();
    db.exec(
      `CREATE TRIGGER no_bump BEFORE UPDATE OF revision ON characters
       BEGIN SELECT RAISE(ABORT, 'no bump'); END`,
    );
    db.close();
    session.receive(frame({ type: 'RENAME', name: 'Anna' }));
    const row = fx.store.getCharacter(c.id)!;
    expect(row.name).toBe('Ann');
    expect(row.revision).toBe(1);
    expect(sink.types()).toEqual(['WELCOME', 'BYE']);
    // The refused write spent no token: once the database works again the rename goes through.
    const db2 = openSecondConnection();
    db2.exec('DROP TRIGGER no_bump');
    db2.close();
    const again = fx.connect(1);
    again.session.receive(resume(c.id));
    again.session.receive(frame({ type: 'RENAME', name: 'Anna' }));
    expect(again.sink.types()).toEqual(['WELCOME', 'PROFILE']);
    expect(fx.store.getCharacter(c.id)!.name).toBe('Anna');
  });

  it('S23 a takeover starts from a fresh validator: a valid MOVE after a desync is accepted', () => {
    const c = fx.character(1, 'Ann', 150, 300);
    const first = fx.join(1, c.id);
    first.session.receive(moveTo(160, 300, 0, 1));
    expect(first.sink.types()).toEqual(['WELCOME', 'CORRECT']);
    first.session.disconnected();
    const second = fx.connect(1);
    second.session.receive(resume(c.id));
    second.session.receive(moveTo(150.25, 300, 0, 1));
    expect(second.sink.types()).toEqual(['WELCOME']);
    expect(fx.room.awakeById.get(c.id)!.validator.authority.x).toBe(9616);
  });

  it('S23 a takeover restarts the 5 s desync clock of the validator', () => {
    const c = fx.character(1, 'Ann', 150, 300);
    const first = fx.join(1, c.id);
    first.session.receive(moveTo(160, 300, 0, 1));
    first.session.disconnected();
    fx.clock.advance(4000);
    fx.room.advance(fx.clock.monotonic());
    const second = fx.connect(1);
    second.session.receive(resume(c.id));
    fx.clock.advance(1500);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeById.get(c.id)?.session).toBe(second.session);
    expect(second.sink.types()).toEqual(['WELCOME']);
  });

  it('S27 WELCOME carries the world hash of the room’s own world (B = 4060547659)', () => {
    fx.close();
    fx = makeFixture({ variant: 'b' });
    const c = fx.character(1, 'Ann', 150, 300);
    const { sink } = fx.join(1, c.id);
    expect(sink.last('WELCOME').worldHash).toBe(4060547659);
    expect(fx.room.worldHash).toBe(4060547659);
  });

  it('S30 a rate-dropped MOVE is not activity: it cannot postpone the idle sleep', () => {
    const c = fx.character(1, 'Ann', 150, 300);
    const { session, sink } = fx.join(1, c.id);
    fx.clock.advance(119_999);
    for (let i = 0; i < 40; i++) session.receive(moveTo(150, 300, 0, 0));
    session.receive(moveTo(150.25, 300, 0, 1));
    expect(sink.types()).toEqual(['WELCOME']);
    fx.clock.advance(1);
    fx.room.advance(fx.clock.monotonic());
    expect(sink.types()).toEqual(['WELCOME', 'BYE']);
  });

  it('a rename and an appearance refused as over-rate leave the bucket and the row alone', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    session.receive(frame({ type: 'RENAME', name: 'Anna' }));
    session.receive(frame({ type: 'RENAME', name: 'Annie' }));
    expect(sink.messages.at(-1)).toEqual({ type: 'REJECT', reason: RejectReason.rate });
    fx.clock.set(fx.clock.now() + 10_000);
    session.receive(frame({ type: 'RENAME', name: 'Annie' }));
    expect(sink.messages.at(-1)).toEqual({ type: 'REJECT', reason: RejectReason.rate });
    fx.clock.advance(10_000);
    session.receive(frame({ type: 'RENAME', name: 'Annie' }));
    expect(sink.messages.at(-1)).toMatchObject({ type: 'PROFILE', name: 'Annie' });
  });
});

describe('a closed session is terminal', () => {
  it('queues nothing behind a terminated session', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    session.terminate('dead');
    session.queue({ type: 'PONG', t: 1, serverTime: 2 });
    expect(session.queued).toEqual([]);
  });
});
