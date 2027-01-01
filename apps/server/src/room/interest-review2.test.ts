import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CELL_SLEEPER_CAP, ForgetReason, quantise, type ServerMessage } from '@stansworld/protocol';
import { playerKey } from '../identity';
import { Interest, type Viewer } from './interest';
import { expectQuiet, makeFixture, playerBytes, RecordingSink, type Fixture } from './kit';
import { Session, type SessionHost } from './session';

// Review round 2 of PR 8: G1 (cap and known expired entries), G2 (refresh never sends
// FORGET(expired)), G3 (one FORGET per session), G4 (an unencodable id in a purge batch) and the
// survivors X07, X08, X11, X12.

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

function poison(sql: string): void {
  const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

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
const forgets = (messages: ServerMessage[]) => messages.filter((m) => m.type === 'FORGET');
const centre = { x: 8 * 64 + 32, z: 8 * 64 + 32 };

const joinAt = (player: number, id: number) => {
  const w = watcher(player, id, centre.x, centre.z);
  interest.attach(w.viewer, w.session, 'wake');
  return w;
};

describe('G1: a known expired sleeper is never evicted by ranking', () => {
  it('48 known foreign sleepers expire, a live owned one arrives: all 48 stay, the newcomer overflows, the purge forgets each once', () => {
    const foreign = Array.from({ length: CELL_SLEEPER_CAP }, (_, i) =>
      fx.character(2, `F${i}`, centre.x, centre.z),
    );
    start();
    const w = joinAt(1, 901);
    const first = cellsOf(w.take()).find((c) => c.sleepers.length > 0)!;
    expect(first.sleepers.map((s) => s.id)).toEqual(foreign.map((s) => s.id));
    fx.clock.advance(fx.room.config.ttlMs);
    const mine = fx.character(1, 'Mine', centre.x, centre.z);
    interest.changed(mine.id);
    mono += 10_000;
    interest.tick();
    const during = cellsOf(w.take()).find((c) => c.sleepers.length > 0 || c.overflow > 0)!;
    expect(during.sleepers.map((s) => s.id)).toEqual(foreign.map((s) => s.id));
    expect(during.overflow).toBe(1);
    interest.forgotten(
      foreign.map((s) => s.id),
      ForgetReason.expired,
    );
    expect(w.take()).toEqual(
      foreign.map((s) => ({ type: 'FORGET', id: s.id, reason: ForgetReason.expired })),
    );
    mono += 10_000;
    interest.tick();
    const after = cellsOf(w.take()).find((c) => c.sleepers.length > 0)!;
    expect(after.sleepers.map((s) => s.id)).toEqual([mine.id]);
    expect(after.overflow).toBe(0);
  });

  it('known expired entries take their slots first; the free slots go to own, then id order', () => {
    const known = Array.from({ length: CELL_SLEEPER_CAP - 2 }, (_, i) =>
      fx.character(2, `K${i}`, centre.x, centre.z),
    );
    start();
    const w = joinAt(1, 901);
    w.take();
    fx.clock.advance(fx.room.config.ttlMs);
    const theirs = fx.character(3, 'Theirs', centre.x, centre.z);
    const mineA = fx.character(1, 'MineA', centre.x, centre.z);
    const mineB = fx.character(1, 'MineB', centre.x, centre.z);
    const mineC = fx.character(1, 'MineC', centre.x, centre.z);
    for (const c of [theirs, mineA, mineB, mineC]) interest.changed(c.id);
    mono += 10_000;
    interest.tick();
    const cell = cellsOf(w.take()).find((c) => c.sleepers.length > 0)!;
    expect(cell.sleepers.map((s) => s.id)).toEqual([mineA.id, mineB.id, ...known.map((s) => s.id)]);
    expect(cell.overflow).toBe(2);
  });
});

describe('G2: refreshSleeper never sends FORGET(expired)', () => {
  it('a refresh of a listed sleeper at the TTL sends nothing; the purge then sends exactly one FORGET', () => {
    const bob = fx.character(2, 'Bob', centre.x, centre.z);
    start();
    const w = joinAt(1, 901);
    w.take();
    fx.clock.advance(fx.room.config.ttlMs);
    interest.changed(bob.id);
    expect(w.take()).toEqual([]);
    mono += 10_000;
    interest.tick();
    expect(forgets(w.take())).toEqual([]);
    interest.forgotten([bob.id], ForgetReason.expired);
    expect(w.take()).toEqual([{ type: 'FORGET', id: bob.id, reason: ForgetReason.expired }]);
  });

  it('a rename of a listed sleeper after it expired (before the purge) still reaches the client, without a FORGET', () => {
    const bob = fx.character(2, 'Bob', centre.x, centre.z);
    start();
    const w = joinAt(1, 901);
    w.take();
    fx.clock.advance(fx.room.config.ttlMs);
    fx.store.updateCharacter(bob.id, { name: 'Bobby' });
    interest.changed(bob.id);
    mono += 10_000;
    interest.tick();
    const seen = w.take();
    expect(forgets(seen)).toEqual([]);
    expect(sleepersOf(seen)).toEqual([
      expect.objectContaining({ id: bob.id, revision: bob.revision + 1 }),
    ]);
  });

  it('a refresh of an expired sleeper nobody knows admits nothing and sends nothing', () => {
    const bob = fx.character(2, 'Bob', centre.x, centre.z);
    fx.clock.advance(fx.room.config.ttlMs);
    start();
    const w = joinAt(1, 901);
    expect(sleepersOf(w.take())).toEqual([]);
    interest.changed(bob.id);
    mono += 10_000;
    interest.tick();
    expect(w.take()).toEqual([]);
    interest.forgotten([bob.id], ForgetReason.expired);
    expect(w.take()).toEqual([]);
  });

  it('through the room: the refresh sends nothing on sink.all, the purge one FORGET', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    fx.room.refreshSleeper(bob.id);
    const { sink } = fx.join(1, me.id);
    sink.clear();
    fx.clock.advance(fx.room.config.ttlMs);
    fx.room.refreshSleeper(bob.id);
    expect(sink.all).toEqual([]);
    fx.room.forget([bob.id]);
    expect(sink.all).toEqual([{ type: 'FORGET', id: bob.id, reason: ForgetReason.expired }]);
  });
});

describe('G3: one FORGET per session for a sleeper known in two cells', () => {
  it('a moved sleeper listed in the old (throttled) and the new cell is forgotten once', () => {
    const mover = fx.character(2, 'Mover', centre.x, centre.z);
    start();
    const w = joinAt(1, 901);
    w.take();
    const fresh = fx.character(2, 'Fresh', centre.x + 1, centre.z);
    interest.changed(fresh.id);
    mono += 10_000;
    interest.tick();
    w.take();
    poison(`UPDATE characters SET x = ${centre.x + 64} WHERE id = ${mover.id}`);
    interest.changed(mover.id);
    mono += 9_999;
    interest.tick();
    const resent = cellsOf(w.take());
    expect(resent.flatMap((c) => c.sleepers.map((s) => s.id))).toContain(mover.id);
    interest.forgotten([mover.id], ForgetReason.expired);
    expect(w.take()).toEqual([{ type: 'FORGET', id: mover.id, reason: ForgetReason.expired }]);
  });
});

describe('G4: an unencodable id does not reject a purge batch', () => {
  it('the valid FORGET arrives, the bad id is logged once, the room stays quiet', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    fx.room.refreshSleeper(bob.id);
    const { sink } = fx.join(1, me.id);
    sink.clear();
    expect(() => fx.room.forget([bob.id, VARINT_MAX + 1])).not.toThrow();
    expect(sink.all).toEqual([{ type: 'FORGET', id: bob.id, reason: ForgetReason.expired }]);
    expect(() => fx.room.forget([VARINT_MAX + 1])).not.toThrow();
    expect(fx.logs.filter((l) => l.includes(String(VARINT_MAX + 1)))).toHaveLength(1);
    expectQuiet(fx.room);
  });

  it('the user listener gets only the valid ids of the batch', () => {
    const seen: number[][] = [];
    fx.close();
    fx = makeFixture({ room: { listener: { onForget: (ids) => seen.push([...ids]) } } });
    fx.room.forget([5, 2 ** 53, VARINT_MAX + 1, VARINT_MAX]);
    expect(seen).toEqual([[5, VARINT_MAX]]);
  });
});

describe('X07 and X08: the log of unencodable rows', () => {
  it('two bad ids with the same revision log twice; the same id again logs once', () => {
    const a = fx.character(2, 'A', centre.x, centre.z);
    const b = fx.character(3, 'B', centre.x + 1, centre.z);
    poison(`UPDATE characters SET revision = ${VARINT_MAX + 1} WHERE id IN (${a.id}, ${b.id})`);
    start();
    joinAt(1, 901);
    joinAt(1, 902);
    const logged = fx.logs.filter((l) => l.includes('cannot be encoded'));
    expect(logged).toHaveLength(2);
    expect(logged.some((l) => l.includes(`character ${a.id} `))).toBe(true);
    expect(logged.some((l) => l.includes(`character ${b.id} `))).toBe(true);
  });

  it('a fractional revision lets HELLO succeed, is left out of the CELLs and logged once', () => {
    const bad = fx.character(3, 'Bad', 150, 300);
    poison(`UPDATE characters SET revision = 1.5 WHERE id = ${bad.id}`);
    fx.reopen();
    const near = fx.character(1, 'Ann', 151, 300);
    const first = fx.join(1, near.id);
    expect(first.session.state).toBe('active');
    expect(first.sink.allTypes()).toEqual(['WELCOME', ...Array(25).fill('CELL')]);
    expect(first.sink.cells.flatMap((c) => (c as Cell).sleepers)).toEqual([]);
    const other = fx.character(4, 'Dee', 152, 300);
    const second = fx.join(4, other.id);
    expect(second.session.state).toBe('active');
    expect(fx.logs.filter((l) => l.includes('cannot be encoded'))).toHaveLength(1);
  });
});

describe('X11: the room throttles CELL resends on the monotonic clock', () => {
  it('a wall-only jump through Room.advance does not bypass the 10 s throttle', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const { sink } = fx.join(1, me.id);
    const added = fx.character(2, 'New', 151, 300);
    fx.room.refreshSleeper(added.id);
    sink.clear();
    fx.clock.set(fx.clock.now() + 3_600_000);
    fx.room.advance(fx.clock.monotonic());
    expect(sink.all).toEqual([]);
    fx.clock.advance(10_000);
    fx.room.advance(fx.clock.monotonic());
    expect(sink.cells.flatMap((c) => (c as Cell).sleepers.map((s) => s.id))).toEqual([added.id]);
  });
});

describe('X12: a re-entrant refresh is queued, not run inline', () => {
  it('a listener that deletes a listed sleeper and refreshes it queues one operation; FORGET follows the return', () => {
    let deleteAndRefresh: () => void = () => undefined;
    const inside: { pending: number; queued: number }[] = [];
    fx.close();
    fx = makeFixture({
      room: {
        listener: {
          onForget: (ids) => {
            if (ids[0] === 77) deleteAndRefresh();
          },
        },
      },
    });
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    fx.room.refreshSleeper(bob.id);
    const { session, sink } = fx.join(1, me.id);
    sink.clear();
    deleteAndRefresh = () => {
      fx.store.deleteAsleepCharacter(playerBytes(2), bob.id);
      fx.room.refreshSleeper(bob.id);
      inside.push({
        pending: fx.room.pendingOperations,
        queued: session.queued.filter((m) => m.type === 'FORGET').length,
      });
    };
    fx.room.forget([77]);
    expect(inside).toEqual([{ pending: 1, queued: 0 }]);
    expect(sink.all).toEqual([{ type: 'FORGET', id: bob.id, reason: ForgetReason.deleted }]);
    expectQuiet(fx.room);
  });
});
