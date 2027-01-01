import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LeaveReason, TICK_MS, type ServerMessage } from '@stansworld/protocol';
import type { RoomListener } from './awake';
import { frame, makeFixture, moveTo, expectQuiet, type Fixture } from './kit';

let fx: Fixture;
beforeEach(() => {
  fx = makeFixture();
});
afterEach(() => fx.close());

const tick = (ms: number) => {
  fx.clock.advance(ms);
  fx.room.advance(fx.clock.monotonic());
};
const kinds = (messages: readonly ServerMessage[]) =>
  messages.filter((m) => m.type !== 'CELL').map((m) => m.type);
const sig = (m: ServerMessage) => `${m.type}${(m as { slot?: number }).slot ?? ''}`;

describe('awake players in the room', () => {
  it('a wake sends ENTER to both sides in the waking operation, after WELCOME and the CELLs', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 153, 300);
    const first = fx.join(1, a.id);
    first.sink.clear();
    const second = fx.join(2, b.id);
    expect(second.sink.allTypes()).toEqual(['WELCOME', ...Array(25).fill('CELL'), 'ENTER']);
    expect(second.sink.all.at(-1)).toMatchObject({ type: 'ENTER', slot: 0, id: a.id, revision: 1 });
    expect(first.sink.all).toEqual([
      expect.objectContaining({ type: 'ENTER', slot: 1, id: b.id, state: 0, revision: 1 }),
    ]);
  });

  it('a disconnect sends no LEAVE; after the grace SLEEP follows and only then the slot is reused', () => {
    const [a, b, c, d] = [1, 2, 3, 4].map((n) => fx.character(n, `P${n}`, 150 + n, 300));
    const viewer = fx.join(1, a.id);
    const leaver = fx.join(2, b.id);
    fx.join(3, c.id);
    viewer.sink.clear();
    leaver.session.disconnected();
    expect(viewer.sink.all).toEqual([]);
    tick(14_999);
    expect(viewer.sink.all).toEqual([]);
    tick(1);
    expect(viewer.sink.all.filter((m) => m.type !== 'CELL')).toEqual([
      { type: 'SLEEP', slot: 1, x: expect.any(Number), z: expect.any(Number), heading: 0 },
    ]);
    const fresh = fx.join(4, d.id);
    expect(fresh.sink.all.at(-1)).toMatchObject({ type: 'ENTER' });
    expect(viewer.sink.all.filter((m) => m.type !== 'CELL').map(sig)).toEqual(['SLEEP1', 'ENTER1']);
    expect(fx.room.slotOccupant(1)?.id).toBe(d.id);
    expectQuiet(fx.room);
  });

  it('a MOVE sends nothing until the tick, then one UPDATE with the stamp and the new position', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 153, 300);
    const watching = fx.join(1, a.id);
    const mover = fx.join(2, b.id);
    watching.sink.clear();
    mover.sink.clear();
    tick(1_000);
    watching.sink.clear();
    mover.session.receive(moveTo(153.25, 300, 5, 1));
    expect(watching.sink.all).toEqual([]);
    fx.room.advance(fx.clock.monotonic());
    expect(watching.sink.all).toEqual([
      {
        type: 'UPDATE',
        tick: Math.floor(fx.clock.now() / TICK_MS) % 256,
        movers: [expect.objectContaining({ slot: 1, heading: 5, state: 1 })],
      },
    ]);
    expect(mover.sink.all).toEqual([]);
    tick(100);
    expect(watching.sink.all).toHaveLength(1);
  });

  it('marks a mover idle 500 ms after its last MOVE', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 153, 300);
    const watching = fx.join(1, a.id);
    const mover = fx.join(2, b.id);
    tick(1_000);
    mover.session.receive(moveTo(153.25, 300, 0, 1));
    fx.room.advance(fx.clock.monotonic());
    watching.sink.clear();
    tick(499);
    expect(watching.sink.all).toEqual([]);
    tick(1);
    expect(watching.sink.all).toEqual([
      expect.objectContaining({
        type: 'UPDATE',
        movers: [expect.objectContaining({ slot: 1, state: 0 })],
      }),
    ]);
    expect(fx.room.awakeById.get(b.id)!.motion).toBe(1);
  });

  it('a player who sends SLEEP shows up as SLEEP to viewers and BYE(asleep) to itself', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 153, 300, 6);
    const watching = fx.join(1, a.id);
    const leaving = fx.join(2, b.id);
    watching.sink.clear();
    leaving.sink.clear();
    leaving.session.receive(frame({ type: 'SLEEP' }));
    expect(watching.sink.all).toEqual([
      { type: 'SLEEP', slot: 1, x: expect.any(Number), z: expect.any(Number), heading: 6 },
    ]);
    expect(leaving.sink.types()).toEqual(['BYE']);
    expect(leaving.sink.world).toEqual([]);
  });

  it('LEAVE(0) reaches the viewer once a walker is beyond 3 cells, and ENTER again when it is back within 2', () => {
    const a = fx.character(1, 'Ann', 100, 400);
    const b = fx.character(2, 'Bob', 102.5, 400);
    const watching = fx.join(1, a.id);
    const walker = fx.join(2, b.id);
    watching.sink.clear();
    let x = 102.5;
    const seen: string[] = [];
    const walk = (dir: number, until: string) => {
      for (let i = 0; i < 200 && !seen.includes(until); i++) {
        fx.clock.advance(1_000);
        x += 2.4 * dir;
        walker.session.receive(moveTo(x, 400, 0, 1));
        fx.room.advance(fx.clock.monotonic());
        seen.push(...kinds(watching.sink.all).filter((t) => t !== 'UPDATE'));
        watching.sink.clear();
      }
    };
    walk(1, 'LEAVE');
    expect(seen).toEqual(['LEAVE']);
    expect(x - 100).toBeGreaterThan(192);
    walk(-1, 'ENTER');
    expect(seen).toEqual(['LEAVE', 'ENTER']);
    expect(x - 100).toBeLessThanOrEqual(192);
    expect(walker.session.state).toBe('active');
    expect(fx.room.awakeById.has(b.id)).toBe(true);
    expect(LeaveReason.aoi).toBe(0);
  });
});

describe('observers cannot change what is sent', () => {
  const throwing: RoomListener = {
    onAttach() {
      throw new Error('boom');
    },
    onMove() {
      throw new Error('boom');
    },
    onSleep() {
      throw new Error('boom');
    },
    onProfile() {
      throw new Error('boom');
    },
    onForget() {
      throw new Error('boom');
    },
  };

  function scenario(listener: RoomListener | undefined): string[][] {
    const f = makeFixture(listener ? { room: { listener } } : undefined);
    try {
      const ids = [1, 2, 3].map((n) => f.character(n, `P${n}`, 150 + n, 300).id);
      const sessions = [1, 2, 3].map((n, i) => f.join(n, ids[i]));
      const step = (ms: number) => {
        f.clock.advance(ms);
        f.room.advance(f.clock.monotonic());
      };
      step(1_000);
      sessions[1].session.receive(moveTo(152.25, 300, 3, 1));
      step(100);
      sessions[1].session.receive(frame({ type: 'RENAME', name: 'Robert' }));
      sessions[2].session.disconnected();
      step(600);
      sessions[0].session.receive(frame({ type: 'SLEEP' }));
      step(20_000);
      f.room.forget([ids[0]]);
      return sessions.map((s) =>
        s.sink.all.map((m) => JSON.stringify(m).replace(/"seed":\d+/, '"seed":0')),
      );
    } finally {
      f.close();
    }
  }

  it('a listener that throws in every hook leaves the room’s own messages identical', () => {
    const plain = scenario(undefined);
    const hostile = scenario(throwing);
    expect(hostile).toEqual(plain);
    expect(plain.flat().some((m) => m.includes('"type":"UPDATE"'))).toBe(true);
    expect(plain.flat().some((m) => m.includes('"type":"SLEEP"'))).toBe(true);
  });

  it('presence has already queued its messages when the user listener runs (room, presence, user)', () => {
    const seen: boolean[] = [];
    let viewer: { pending: boolean } | undefined;
    const f = makeFixture({
      room: {
        listener: {
          onAttach: (_c, _s, kind) => {
            if (kind === 'wake' && viewer) seen.push(viewer.pending);
          },
          onSleep: () => {
            if (viewer) seen.push(viewer.pending);
          },
        },
      },
    });
    try {
      const a = f.character(1, 'Ann', 150, 300);
      const b = f.character(2, 'Bob', 153, 300);
      const first = f.join(1, a.id);
      first.session.deliver();
      viewer = first.session;
      const second = f.join(2, b.id);
      expect(seen).toEqual([true]);
      first.session.deliver();
      second.session.receive(frame({ type: 'SLEEP' }));
      expect(seen).toEqual([true, true]);
    } finally {
      f.close();
    }
  });

  it('a rename that raises the revision reaches the ENTER of a later viewer', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 153, 300);
    const c = fx.character(3, 'Cy', 156, 300);
    fx.join(1, a.id);
    const renamer = fx.join(2, b.id);
    renamer.session.receive(frame({ type: 'RENAME', name: 'Robert' }));
    const late = fx.join(3, c.id);
    const enters = late.sink.all.filter((m) => m.type === 'ENTER');
    expect(enters.map((m) => (m as { revision: number }).revision)).toEqual([1, 2]);
  });
});

describe('review round 1', () => {
  const setup = () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 153, 300);
    const watching = fx.join(1, a.id);
    const mover = fx.join(2, b.id);
    return { b, watching, mover };
  };

  it('a repeated MOVE is an accepted MOVE: it postpones idle', () => {
    const { watching, mover } = setup();
    tick(1_000);
    mover.session.receive(moveTo(153.25, 300, 0, 1));
    tick(300);
    mover.session.receive(moveTo(153.25, 300, 0, 1));
    watching.sink.clear();
    tick(200);
    expect(watching.sink.all).toEqual([]);
    tick(299);
    expect(watching.sink.all).toEqual([]);
    tick(1);
    expect(watching.sink.all).toEqual([
      expect.objectContaining({
        type: 'UPDATE',
        movers: [expect.objectContaining({ slot: 1, state: 0 })],
      }),
    ]);
  });

  it('a repeated MOVE after idle shows the motion again, without counting as activity', () => {
    const { b, watching, mover } = setup();
    tick(1_000);
    mover.session.receive(moveTo(153.25, 300, 0, 1));
    tick(500);
    watching.sink.clear();
    const before = fx.room.awakeById.get(b.id)!.lastActivityMono;
    tick(200);
    mover.session.receive(moveTo(153.25, 300, 0, 1));
    tick(100);
    expect(watching.sink.all).toEqual([
      expect.objectContaining({
        type: 'UPDATE',
        movers: [expect.objectContaining({ slot: 1, state: 1 })],
      }),
    ]);
    expect(fx.room.awakeById.get(b.id)!.lastActivityMono).toBe(before);
  });

  it('a corrected or discarded MOVE is not an accepted MOVE: idle still arrives on time', () => {
    const { watching, mover } = setup();
    tick(1_000);
    mover.session.receive(moveTo(153.25, 300, 0, 1));
    tick(300);
    mover.session.receive(moveTo(900, 900, 0, 1));
    tick(100);
    mover.session.receive(moveTo(900, 900, 0, 1));
    watching.sink.clear();
    tick(100);
    expect(watching.sink.all.filter((m) => m.type === 'UPDATE')).toHaveLength(1);
  });

  it('a repeated MOVE does not reach the public onMove hook', () => {
    const moves: number[] = [];
    const f = makeFixture({ room: { listener: { onMove: (c) => moves.push(c.id) } } });
    try {
      const b = f.character(2, 'Bob', 153, 300);
      const mover = f.join(2, b.id);
      f.clock.advance(1_000);
      f.room.advance(f.clock.monotonic());
      mover.session.receive(moveTo(153.25, 300, 0, 1));
      f.clock.advance(100);
      f.room.advance(f.clock.monotonic());
      mover.session.receive(moveTo(153.25, 300, 0, 1));
      expect(moves).toEqual([b.id]);
    } finally {
      f.close();
    }
  });

  it('a throwing presence seam never escapes a MOVE', () => {
    const { mover } = setup();
    const presence = (fx.room as unknown as { presence: { moved(): void } }).presence;
    presence.moved = () => {
      throw new Error('presence broke');
    };
    tick(1_000);
    expect(() => mover.session.receive(moveTo(153.25, 300, 0, 1))).not.toThrow();
    tick(200);
    expect(() => mover.session.receive(moveTo(153.25, 300, 0, 1))).not.toThrow();
    expectQuiet(fx.room);
  });

  it('a fault in the room sleep hook is logged before presence has queued its SLEEP', () => {
    const seen: boolean[] = [];
    let viewer: { pending: boolean } | undefined;
    const f = makeFixture({
      room: {
        log: (m) => {
          if (m.includes('onSleep failed') && viewer) seen.push(viewer.pending);
        },
      },
    });
    try {
      const a = f.character(1, 'Ann', 150, 300);
      const b = f.character(2, 'Bob', 153, 300);
      const first = f.join(1, a.id);
      const second = f.join(2, b.id);
      first.session.deliver();
      viewer = first.session;
      const real = f.store.getCharacter.bind(f.store);
      f.store.getCharacter = (id: number) => {
        if (id === b.id) throw new Error('lookup failed');
        return real(id);
      };
      second.session.receive(frame({ type: 'SLEEP' }));
      expect(seen).toEqual([false]);
      expect(first.sink.all.filter((m) => m.type === 'SLEEP')).toHaveLength(1);
    } finally {
      f.close();
    }
  });
});
