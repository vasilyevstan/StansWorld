import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CELL_SLEEPER_CAP, ForgetReason, quantise, type ServerMessage } from '@stansworld/protocol';
import { playerKey } from '../identity';
import { Interest, type Viewer } from './interest';
import { frame, makeFixture, playerBytes, RecordingSink, type Fixture } from './kit';
import { Session, type SessionHost } from './session';

// Review round 1 of PR 8: the findings F1, F2 and the surviving mutants N10, N13, N14, N17, N19,
// N23, and the helper pin of F3.

const host: SessionHost = { handleFrame: () => undefined, handleDisconnected: () => undefined };
const VARINT_MAX = 268435455;

let fx: Fixture;
let mono: number;
let interest: Interest;
beforeEach(() => {
  fx = makeFixture();
  mono = 1000;
});
afterEach(() => fx.close());

const start = () => {
  interest = new Interest({
    store: fx.store,
    ttlMs: fx.room.config.ttlMs,
    mono: () => mono,
    wall: () => fx.clock.now(),
    log: (m) => fx.logs.push(m),
  });
};

interface Watcher {
  viewer: Viewer;
  session: Session;
  take(): ServerMessage[];
}

function watcher(player: number, id: number, x: number, z: number): Watcher {
  const sink = new RecordingSink();
  const session = new Session(host, sink, playerBytes(player), playerKey(playerBytes(player)));
  session.state = 'active';
  const viewer: Viewer = {
    id,
    playerKey: playerKey(playerBytes(player)),
    session,
    validator: { authority: { x: quantise(x), z: quantise(z) } },
  };
  return {
    viewer,
    session,
    take() {
      session.deliver();
      const out = [...sink.all];
      sink.clear();
      return out;
    },
  };
}

type Cell = Extract<ServerMessage, { type: 'CELL' }>;
const cellsOf = (messages: ServerMessage[]) => messages.filter((m) => m.type === 'CELL') as Cell[];
const sleepersOf = (messages: ServerMessage[]) => cellsOf(messages).flatMap((c) => c.sleepers);
const foreignKeys = (messages: ServerMessage[], type: string) =>
  messages.filter((m) => m.type === type);
const centre = { x: 8 * 64 + 32, z: 8 * 64 + 32 };

const joinAt = (id: number) => {
  const w = watcher(1, id, centre.x, centre.z);
  interest.attach(w.viewer, w.session, 'wake');
  return w;
};

describe('F1: a known sleeper leaves only through FORGET', () => {
  it('rename just before the TTL, a tick at the TTL, then the purge: FORGET(expired) exactly once', () => {
    const bob = fx.character(2, 'Bob', centre.x, centre.z);
    start();
    const w = joinAt(901);
    expect(sleepersOf(w.take()).map((s) => s.id)).toEqual([bob.id]);
    const ttl = fx.room.config.ttlMs;
    fx.clock.advance(ttl - 1000);
    fx.store.updateCharacter(bob.id, { name: 'Bobby' });
    interest.changed(bob.id);
    fx.clock.advance(1000);
    mono += 10_000;
    interest.tick();
    const atTick = w.take();
    expect(foreignKeys(atTick, 'FORGET')).toEqual([]);
    for (const cell of cellsOf(atTick)) expect(cell.sleepers.map((s) => s.id)).toEqual([bob.id]);
    interest.forgotten([bob.id], ForgetReason.expired);
    expect(w.take()).toEqual([{ type: 'FORGET', id: bob.id, reason: ForgetReason.expired }]);
    mono += 60_000;
    interest.tick();
    expect(w.take()).toEqual([]);
  });

  it('a subscriber that arrives when the sleeper has expired is not told about it', () => {
    const bob = fx.character(2, 'Bob', centre.x, centre.z);
    start();
    const early = joinAt(901);
    early.take();
    fx.clock.advance(fx.room.config.ttlMs);
    const late = joinAt(902);
    expect(sleepersOf(late.take())).toEqual([]);
    interest.forgotten([bob.id], ForgetReason.expired);
    expect(foreignKeys(late.take(), 'FORGET')).toEqual([]);
    expect(foreignKeys(early.take(), 'FORGET')).toHaveLength(1);
  });

  it('an expired known entry holds its slot under the cap until the purge', () => {
    const bob = fx.character(2, 'Bob', centre.x, centre.z);
    fx.clock.advance(1000);
    const others = Array.from({ length: CELL_SLEEPER_CAP }, (_, i) =>
      fx.character(2, `S${i}`, centre.x, centre.z),
    );
    start();
    const w = joinAt(901);
    const first = cellsOf(w.take()).find((c) => c.sleepers.length > 0)!;
    expect(first.sleepers.map((s) => s.id)).toEqual([
      bob.id,
      ...others.slice(0, CELL_SLEEPER_CAP - 1).map((s) => s.id),
    ]);
    expect(first.overflow).toBe(1);
    fx.clock.advance(fx.room.config.ttlMs - 1000);
    fx.store.updateCharacter(others[0].id, { name: 'Renamed' });
    interest.changed(others[0].id);
    mono += 10_000;
    interest.tick();
    const during = cellsOf(w.take()).find((c) => c.sleepers.length > 0)!;
    expect(during.sleepers[0].id).toBe(bob.id);
    expect(during.sleepers).toHaveLength(CELL_SLEEPER_CAP);
    expect(during.overflow).toBe(1);
    interest.forgotten([bob.id], ForgetReason.expired);
    expect(w.take()).toEqual([{ type: 'FORGET', id: bob.id, reason: ForgetReason.expired }]);
    mono += 10_000;
    interest.tick();
    const after = cellsOf(w.take()).find((c) => c.sleepers.length > 0)!;
    expect(after.sleepers).toHaveLength(CELL_SLEEPER_CAP);
    expect(after.overflow).toBe(0);
    expect(after.sleepers.some((s) => s.id === bob.id)).toBe(false);
  });
});

function poison(sql: string): void {
  const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

describe('F2: an unencodable sleeper is left out and cannot break a neighbour', () => {
  it('a revision past the varint range is left out, logged once, and the neighbour still joins', () => {
    const good = fx.character(2, 'Good', centre.x, centre.z);
    const bad = fx.character(3, 'Bad', centre.x + 1, centre.z);
    poison(`UPDATE characters SET revision = ${VARINT_MAX + 1} WHERE id = ${bad.id}`);
    start();
    for (const id of [901, 902]) {
      const w = joinAt(id);
      const cells = cellsOf(w.take());
      expect(cells).toHaveLength(25);
      expect(cells.flatMap((c) => c.sleepers.map((s) => s.id))).toEqual([good.id]);
      expect(cells.every((c) => c.overflow === 0)).toBe(true);
    }
    expect(fx.logs.filter((l) => l.includes(String(bad.id)))).toHaveLength(1);
  });

  it('an id past the varint range is left out too', () => {
    const good = fx.character(2, 'Good', centre.x, centre.z);
    poison(`UPDATE sqlite_sequence SET seq = ${VARINT_MAX} WHERE name = 'characters'`);
    const bad = fx.character(3, 'Bad', centre.x + 1, centre.z);
    expect(bad.id).toBe(VARINT_MAX + 1);
    start();
    const w = joinAt(901);
    expect(sleepersOf(w.take()).map((s) => s.id)).toEqual([good.id]);
    expect(fx.logs.filter((l) => l.includes(String(bad.id)))).toHaveLength(1);
  });

  it('a poisoned row does not stop a HELLO in the room: WELCOME and the 25 CELLs arrive', () => {
    const bad = fx.character(3, 'Bad', 150, 300);
    poison(`UPDATE characters SET revision = ${VARINT_MAX + 1} WHERE id = ${bad.id}`);
    fx.reopen();
    const near = fx.character(1, 'Ann', 151, 300);
    const { sink, session } = fx.join(1, near.id);
    expect(session.state).toBe('active');
    expect(sink.allTypes()).toEqual(['WELCOME', ...Array(25).fill('CELL')]);
    expect(sink.cells.flatMap((c) => (c as Cell).sleepers)).toEqual([]);
  });

  it('the largest valid id and revision round-trip through CELL and FORGET', () => {
    fx.character(2, 'Seed', 10, 10);
    poison(`UPDATE sqlite_sequence SET seq = ${VARINT_MAX - 1} WHERE name = 'characters'`);
    const top = fx.character(3, 'Top', centre.x, centre.z);
    expect(top.id).toBe(VARINT_MAX);
    poison(`UPDATE characters SET revision = ${VARINT_MAX} WHERE id = ${top.id}`);
    start();
    const w = joinAt(901);
    expect(sleepersOf(w.take())).toEqual([
      expect.objectContaining({ id: VARINT_MAX, revision: VARINT_MAX }),
    ]);
    interest.forgotten([VARINT_MAX], ForgetReason.expired);
    expect(w.take()).toEqual([{ type: 'FORGET', id: VARINT_MAX, reason: ForgetReason.expired }]);
  });
});

describe('F4: survivors of the reviewer’s mutations', () => {
  it('N10: the 10 s throttle runs on the monotonic clock; a wall-clock jump alone resends nothing', () => {
    start();
    const w = joinAt(901);
    w.take();
    const added = fx.character(2, 'New', centre.x, centre.z);
    interest.changed(added.id);
    fx.clock.advance(3_600_000);
    interest.tick();
    expect(w.take()).toEqual([]);
    mono += 9_999;
    interest.tick();
    expect(w.take()).toEqual([]);
    mono += 1;
    interest.tick();
    expect(sleepersOf(w.take()).map((s) => s.id)).toEqual([added.id]);
  });

  it('N13: deleting the hidden 49th sleeper changes only the overflow, and that is resent', () => {
    const all = Array.from({ length: CELL_SLEEPER_CAP + 1 }, (_, i) =>
      fx.character(2, `S${i}`, centre.x, centre.z),
    );
    start();
    const w = joinAt(901);
    const first = cellsOf(w.take()).find((c) => c.sleepers.length > 0)!;
    expect(first.overflow).toBe(1);
    const hidden = all[CELL_SLEEPER_CAP];
    fx.store.deleteAsleepCharacter(playerBytes(2), hidden.id);
    interest.changed(hidden.id);
    expect(w.take()).toEqual([]);
    mono += 10_000;
    interest.tick();
    const after = cellsOf(w.take());
    expect(after).toHaveLength(1);
    expect(after[0].overflow).toBe(0);
    expect(after[0].sleepers).toHaveLength(CELL_SLEEPER_CAP);
  });

  it('N17: a FORGET does not clear the pending change of an unrelated sleeper in the same cell', () => {
    const old = fx.character(2, 'Old', centre.x, centre.z);
    start();
    const w = joinAt(901);
    w.take();
    const fresh = fx.character(2, 'Fresh', centre.x + 1, centre.z);
    interest.changed(fresh.id);
    fx.store.deleteAsleepCharacter(playerBytes(2), old.id);
    interest.changed(old.id);
    expect(w.take()).toEqual([{ type: 'FORGET', id: old.id, reason: ForgetReason.deleted }]);
    mono += 10_000;
    interest.tick();
    expect(sleepersOf(w.take()).map((s) => s.id)).toEqual([fresh.id]);
  });

  it('N17: a FORGET for a sleeper that moved cells keeps the old cell’s unrelated pending change', () => {
    const mover = fx.character(2, 'Mover', centre.x, centre.z);
    start();
    const w = joinAt(901);
    w.take();
    const fresh = fx.character(2, 'Fresh', centre.x + 1, centre.z);
    interest.changed(fresh.id);
    poison(`UPDATE characters SET x = ${centre.x + 64} WHERE id = ${mover.id}`);
    interest.changed(mover.id);
    fx.store.deleteAsleepCharacter(playerBytes(2), mover.id);
    interest.changed(mover.id);
    expect(w.take()).toEqual([{ type: 'FORGET', id: mover.id, reason: ForgetReason.deleted }]);
    mono += 10_000;
    interest.tick();
    expect(sleepersOf(w.take()).map((s) => s.id)).toEqual([fresh.id]);
  });

  it('N23: fractional metres are sent as the quantised wire value', () => {
    fx.character(2, 'Frac', 150.25, 300.25);
    start();
    const w = watcher(1, 901, 150, 300);
    interest.attach(w.viewer, w.session, 'wake');
    expect(sleepersOf(w.take())).toEqual([expect.objectContaining({ x: 9616, z: 19216 })]);
  });
});

describe('N14 and the helper pin', () => {
  it('N14: a valid refreshSleeper takes exactly one sample of each clock', () => {
    const c = fx.character(1, 'Ann', 150, 300);
    const wall = fx.clock.wallReads;
    const monoReads = fx.clock.monoReads;
    fx.room.refreshSleeper(c.id);
    expect(fx.clock.wallReads - wall).toBe(1);
    expect(fx.clock.monoReads - monoReads).toBe(1);
  });

  it('F3: messages leaves CELL out and all has it', () => {
    const c = fx.character(1, 'Ann', 150, 300);
    const { sink } = fx.join(1, c.id);
    expect(sink.types()).toEqual(['WELCOME']);
    expect(sink.allTypes()).toEqual(['WELCOME', ...Array(25).fill('CELL')]);
    expect(sink.cells).toHaveLength(25);
    sink.clear();
    expect(sink.all).toEqual([]);
    expect(sink.cells).toEqual([]);
  });
});

describe('F5: re-entry from CELL and FORGET callbacks', () => {
  it('a sink that calls refreshSleeper and forget from inside a CELL: FIFO, one sample each, quiet after', () => {
    const forgotten: number[][] = [];
    const order: string[] = [];
    fx.close();
    fx = makeFixture({
      room: {
        listener: {
          onForget: (ids) => {
            order.push(`onForget:${ids.join(',')}`);
            forgotten.push([...ids]);
          },
        },
      },
    });
    const a2 = fx.character(1, 'Ann', 150, 300);
    const b2 = fx.character(2, 'Bob', 160, 300);
    const { session, sink } = fx.connect(1);
    let fired = false;
    sink.onSend = (messages) => {
      if (fired || !messages.some((m) => m.type === 'CELL')) return;
      fired = true;
      order.push('cell-callback');
      fx.room.refreshSleeper(b2.id);
      order.push('after-refresh-call');
      fx.room.forget([77]);
      order.push('after-forget-call');
    };
    const wall = fx.clock.wallReads;
    const monoReads = fx.clock.monoReads;
    session.receive(frame({ type: 'HELLO', version: 1, characterId: a2.id }));
    expect(order).toEqual([
      'cell-callback',
      'after-refresh-call',
      'after-forget-call',
      'onForget:77',
    ]);
    expect(forgotten).toEqual([[77]]);
    // HELLO and refreshSleeper sample once each; forget takes no sample.
    expect(fx.clock.wallReads - wall).toBe(2);
    expect(fx.clock.monoReads - monoReads).toBe(2);
    expect(fx.room.pendingOperations).toBe(0);
    expect(fx.room.registeredSessions.size).toBe(1);
    sink.clear();
    fx.clock.advance(10_000);
    fx.room.advance(fx.clock.monotonic());
    expect(sink.cells.flatMap((c) => (c as Cell).sleepers.map((s) => s.id))).toEqual([b2.id]);
  });

  it('a listener that calls refreshSleeper from onForget runs after the forget finished', () => {
    const seen: string[] = [];
    const holder: { f2?: Fixture } = {};
    const listener = {
      onForget(ids: readonly number[]) {
        seen.push(`forget:${ids.join(',')}`);
        if (ids[0] === 77) holder.f2!.room.refreshSleeper(1);
      },
    };
    const f2 = makeFixture({ room: { listener } });
    holder.f2 = f2;
    try {
      f2.room.forget([77]);
      seen.push('returned');
      expect(seen).toEqual(['forget:77', 'returned']);
      expect(f2.room.pendingOperations).toBe(0);
    } finally {
      f2.close();
    }
  });
});
