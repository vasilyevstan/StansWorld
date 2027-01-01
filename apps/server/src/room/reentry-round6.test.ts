import { afterEach, describe, expect, it } from 'vitest';
import { encodeServerFrame, quantise, type ServerMessage } from '@stansworld/protocol';
import { createTestWorld } from '@stansworld/world';
import { TestClock } from '../clock';
import { CharacterState } from '../store';
import { MAX_CHAINED_OPERATIONS, MAX_SETTLE_PASSES, resolveRoomConfig } from './config';
import { ClockError, RoomError } from './errors';
import { Room } from './room';
import {
  catalog,
  frame,
  hello,
  makeFixture,
  moveTo,
  type Fixture,
  type FixtureOptions,
} from './kit';

const ping = (t: number) => frame({ type: 'PING', t });
const PROBE = 4242;

let fx: Fixture;
const build = (options: FixtureOptions = {}): Fixture => {
  fx = makeFixture(options);
  return fx;
};
afterEach(() => fx.close());

const thrown = (fn: () => void): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
};

type Handle = ReturnType<Fixture['connect']>;

// Arms `trigger` so that its next PONG floods the queue to the cap, then runs `then`.
const armCap = (trigger: Handle, then: () => void): void => {
  let seen = 0;
  trigger.sink.onSend = (messages) => {
    if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
    for (let i = 0; i < 999; i++) trigger.session.receive(ping(i));
    then();
  };
};

describe('R6-1 F25 disposal is one bounded pass and nothing joins the queue while it runs', () => {
  it('305 generations of forget + connect in close: at most 100 closes in the capped call, no forget runs', () => {
    const forgotten: number[][] = [];
    build({ room: { listener: { onForget: (ids) => forgotten.push([...ids]) } } });
    const ann = fx.character(1, 'Ann');
    fx.character(2, 'Bob');
    const trigger = fx.join(1, ann.id);
    const handles: Handle[] = [];
    let closes = 0;
    const spawn = (): void => {
      if (handles.length >= 305) return;
      const handle = fx.connect(2);
      handles.push(handle);
      handle.sink.onClose = () => {
        closes += 1;
        fx.room.forget([PROBE]);
        spawn();
      };
    };
    armCap(trigger, spawn);
    expect((thrown(() => trigger.session.receive(ping(1000))) as RoomError).code).toBe(
      'reentry_limit',
    );
    expect(closes).toBeLessThanOrEqual(MAX_SETTLE_PASSES);
    expect(forgotten).toEqual([]);
    expect(handles.every((h) => h.session.state === 'closed')).toBe(true);
    for (let i = 0; i < 10; i++) trigger.session.receive(ping(i));
    fx.room.shutdown();
    expect(handles).toHaveLength(305);
    expect(handles.every((h) => h.sink.closed === 1)).toBe(true);
    expect(fx.room.registeredSessions.size).toBe(0);
  });

  it('a sink that connects again on every close cannot hold the capped call', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const trigger = fx.join(1, ann.id);
    const budget = 2 * MAX_CHAINED_OPERATIONS * MAX_SETTLE_PASSES;
    let closes = 0;
    let on = true;
    const spawn = (): void => {
      if (!on || closes >= budget) return;
      const handle = fx.connect(2);
      handle.sink.onClose = () => {
        closes += 1;
        fx.room.forget([PROBE]);
        spawn();
      };
    };
    armCap(trigger, spawn);
    expect(thrown(() => trigger.session.receive(ping(1000)))).toBeInstanceOf(RoomError);
    on = false;
    expect(closes).toBeLessThan(budget);
    expect(closes).toBeLessThanOrEqual(MAX_SETTLE_PASSES);
  });

  // Each call a close callback makes during disposal is dropped with the rest of the chain.
  const discarded: [string, (ctx: Ctx) => void, (ctx: Ctx) => void][] = [
    [
      'handleFrame with a valid HELLO',
      (c) => c.bob.session.receive(hello(c.bobId)),
      (c) => {
        expect(fx.store.getCharacter(c.bobId)!.state).toBe(CharacterState.asleep);
        expect(c.bob.sink.messages).toEqual([]);
        expect(fx.room.awakeCount).toBe(1);
      },
    ],
    [
      'advance',
      () => fx.room.advance(fx.clock.monotonic() + 200_000),
      (c) => {
        expect(fx.store.getCharacter(c.annId)!.state).toBe(CharacterState.awake);
        expect(c.sleeps).toBe(0);
      },
    ],
    [
      'handleDisconnected',
      (c) => c.ann.session.disconnected(),
      (c) => expect(fx.room.awakeById.get(c.annId)!.session).toBe(c.ann.session),
    ],
    ['forget', () => fx.room.forget([PROBE]), (c) => expect(c.forgets).toBe(0)],
    [
      'shutdown',
      () => fx.room.shutdown(),
      (c) => {
        expect(fx.room.awakeCount).toBe(1);
        expect(c.ann.sink.types()).not.toContain('BYE');
      },
    ],
  ];
  interface Ctx {
    ann: Handle;
    bob: Handle;
    annId: number;
    bobId: number;
    sleeps: number;
    forgets: number;
  }

  for (const [name, act, check] of discarded) {
    it(`${name} made by a close callback during disposal has no effect, even after a later call`, () => {
      const ctx = { sleeps: 0, forgets: 0 } as Ctx;
      build({
        room: {
          listener: {
            onSleep: () => (ctx.sleeps += 1),
            onForget: () => (ctx.forgets += 1),
          },
        },
      });
      ctx.annId = fx.character(1, 'Ann').id;
      ctx.bobId = fx.character(2, 'Bob').id;
      ctx.ann = fx.join(1, ctx.annId);
      ctx.bob = fx.connect(2);
      let inside: unknown;
      armCap(ctx.ann, () => {
        const dropped = fx.connect(3);
        dropped.sink.onClose = () => {
          try {
            act(ctx);
          } catch (error) {
            inside = error;
          }
        };
      });
      expect((thrown(() => ctx.ann.session.receive(ping(1000))) as RoomError).code).toBe(
        'reentry_limit',
      );
      expect(inside).toBeUndefined();
      ctx.ann.session.receive(ping(1001));
      check(ctx);
    });
  }

  it('a normal exit runs no extra flush: a chain of closes past the settle bound ends on the next call', () => {
    build();
    const trigger = fx.join(1, fx.character(1, 'Ann').id);
    const chain: Handle[] = [];
    for (let i = 0; i < 150; i++) {
      const handle = fx.connect(2);
      if (i > 0) handle.sink.onClose = () => chain[i - 1].session.terminate('quiet');
      chain.push(handle);
    }
    chain[149].session.terminate('quiet');
    trigger.session.receive(ping(1));
    expect(chain.filter((h) => h.sink.closed === 1)).toHaveLength(MAX_SETTLE_PASSES);
    trigger.session.receive(ping(2));
    expect(chain.every((h) => h.sink.closed === 1)).toBe(true);
    expect(fx.room.registeredSessions.size).toBe(1);
  });

  it('arguments are still validated while the queue is disposed', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const trigger = fx.join(1, ann.id);
    const errors: unknown[] = [];
    armCap(trigger, () => {
      const dropped = fx.connect(2);
      dropped.sink.onClose = () => {
        errors.push(thrown(() => fx.room.forget(['x'] as unknown as number[])));
        errors.push(thrown(() => fx.room.advance(Number.NaN)));
        errors.push(thrown(() => fx.room.connect(new Uint8Array(3), dropped.sink)));
      };
    });
    thrown(() => trigger.session.receive(ping(1000)));
    expect(errors[0]).toBeInstanceOf(RangeError);
    expect(errors[1]).toBeInstanceOf(ClockError);
    expect((errors[2] as RoomError).code).toBe('bad_argument');
  });
});

describe('R6-2 F26 a second encoder fault cannot wedge the drain', () => {
  const poisonA: ServerMessage = { type: 'PONG', t: 2 ** 40, serverTime: 1 };
  const poisonB: ServerMessage = { type: 'PONG', t: -1, serverTime: 1 };
  const errorOf = (message: ServerMessage): string => {
    try {
      encodeServerFrame([message]);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('the encoder accepted a message it must refuse');
  };

  const setup = (
    poisoned: ServerMessage[],
    withConnect: boolean,
    onLateClose?: (handles: Handle[]) => void,
  ) => {
    const forgotten: number[][] = [];
    const holder: { handles: Handle[]; late?: Handle } = { handles: [] };
    build({
      room: {
        listener: {
          onForget: (ids) => forgotten.push([...ids]),
          onMove: () => {
            poisoned.forEach((m, i) => holder.handles[i + 1].session.queue(m));
            holder.handles[3].session.queue({ type: 'PONG', t: 7, serverTime: 8 });
            if (withConnect) {
              holder.late = fx.connect(5);
              holder.late.sink.onClose = () => onLateClose?.(holder.handles);
            }
          },
        },
      },
    });
    for (let i = 1; i <= 4; i++) holder.handles.push(fx.join(i, fx.character(i, `P${i}`).id));
    return { holder, forgotten };
  };
  // handles: 0 = the mover, 1 and 2 = poisoned, 3 = healthy.
  const move = (holder: { handles: Handle[] }) =>
    thrown(() => holder.handles[0].session.receive(moveTo(150.25, 300, 0, 1)));

  it('two poisoned sessions and a queued connect: the first error wins, the second is logged, the rest is served', () => {
    const { holder, forgotten } = setup([poisonA, poisonB], true);
    const error = move(holder) as Error;
    expect(error.message).toBe(errorOf(poisonA));
    expect(fx.logs.some((l) => l.includes(errorOf(poisonB)))).toBe(true);
    expect(holder.handles[3].sink.messages.at(-1)).toMatchObject({ type: 'PONG', t: 7 });
    expect(holder.late!.sink.closed).toBe(1);
    expect(holder.late!.sink.messages).toEqual([]);
    holder.handles[0].session.receive(ping(9));
    expect(holder.handles[0].sink.messages.at(-1)).toMatchObject({ type: 'PONG', t: 9 });
    fx.room.forget([PROBE]);
    expect(forgotten).toEqual([[PROBE]]);
    fx.room.shutdown();
    expect(fx.room.awakeCount).toBe(0);
  });

  it('one poisoned session alone: its error reaches the caller and the next call runs', () => {
    const { holder, forgotten } = setup([poisonA], false);
    expect((move(holder) as Error).message).toBe(errorOf(poisonA));
    expect(holder.handles[3].sink.messages.at(-1)).toMatchObject({ type: 'PONG', t: 7 });
    holder.handles[1].session.receive(ping(3));
    expect(holder.handles[1].sink.messages.at(-1)).toMatchObject({ type: 'PONG', t: 3 });
    fx.room.forget([PROBE]);
    expect(forgotten).toEqual([[PROBE]]);
  });

  it('Z05: one encoder fault and a queued connect: the connect is disposed, not awaiting', () => {
    const { holder } = setup([poisonA], true);
    expect((move(holder) as Error).message).toBe(errorOf(poisonA));
    expect(holder.late!.session.state).toBe('closed');
    expect(holder.late!.sink.closed).toBe(1);
    expect(fx.room.registeredSessions.has(holder.late!.session)).toBe(false);
  });

  it('a second fault raised while the queue is disposed is logged; the first reaches the caller', () => {
    const { holder } = setup([poisonA], true, (handles) => handles[2].session.queue(poisonB));
    expect((move(holder) as Error).message).toBe(errorOf(poisonA));
    expect(fx.logs.some((l) => l.includes('second fault') && l.includes(errorOf(poisonB)))).toBe(
      true,
    );
    expect(holder.late!.sink.closed).toBe(1);
  });

  it('an encoder fault wins over the operation’s own error', () => {
    const { holder } = setup([poisonA], false);
    const real = fx.store.sleepCharacter;
    fx.store.sleepCharacter = () => {
      throw new Error('disk says no');
    };
    const both = frame(
      { type: 'MOVE', x: quantise(150.25), z: quantise(300), heading: 0, state: 1 },
      { type: 'SLEEP' },
    );
    const error = thrown(() => holder.handles[0].session.receive(both)) as Error;
    fx.store.sleepCharacter = real;
    expect(error.message).toBe(errorOf(poisonA));
  });

  it('an encoder fault raised while the capped queue is disposed wins over reentry_limit', () => {
    build();
    const trigger = fx.join(1, fx.character(1, 'Ann').id);
    const b = fx.join(2, fx.character(2, 'Bob').id);
    armCap(trigger, () => {
      const late = fx.connect(5);
      late.sink.onClose = () => b.session.queue(poisonA);
    });
    const error = thrown(() => trigger.session.receive(ping(1000))) as Error;
    expect(error).not.toBeInstanceOf(RoomError);
    expect(error.message).toBe(errorOf(poisonA));
  });
});

describe('R6-3 F27 a reading or option that cannot be printed never becomes a TypeError', () => {
  const weird: [string, () => unknown][] = [
    ['Object.create(null)', () => Object.create(null)],
    ['a Symbol', () => Symbol('reading')],
    [
      'an object whose toString throws',
      () => ({
        toString() {
          throw new Error('no text');
        },
      }),
    ],
  ];

  for (const [label, make] of weird) {
    describe(label, () => {
      for (const [clockName, force] of [
        ['wall', (c: TestClock, v: unknown) => c.forceWall(v as number)],
        ['monotonic', (c: TestClock, v: unknown) => c.forceMonotonic(v as number)],
      ] as const) {
        it(`as the raw ${clockName} reading: connect, receive and advance throw ClockError`, () => {
          build();
          const c = fx.character(1, 'Ann');
          const joined = fx.join(1, c.id);
          force(fx.clock, make());
          expect(() => fx.connect(2)).toThrow(ClockError);
          expect(() => joined.session.receive(ping(1))).toThrow(ClockError);
          expect(() => fx.room.advance(fx.clock.monotonic() as number)).toThrow(ClockError);
          force(fx.clock, undefined);
        });

        it(`as the raw ${clockName} reading: disconnected and shutdown use the last good sample`, () => {
          build();
          const c = fx.character(1, 'Ann');
          const joined = fx.join(1, c.id);
          force(fx.clock, make());
          expect(() => joined.session.disconnected()).not.toThrow();
          expect(() => fx.room.shutdown()).not.toThrow();
          force(fx.clock, undefined);
          expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
        });
      }

      it('as the store world seed, the world epoch, maxAwake, a positive option and ttlMs: bad_config', () => {
        build();
        const world = createTestWorld('a');
        const make2 = (store: object, config?: object, ttlMs = 1000) =>
          new Room({
            store: store as never,
            clock: fx.clock,
            catalog,
            world,
            capsule: world.capsule,
            ttlMs,
            config,
            log: () => {},
          });
        const code = (fn: () => unknown) => (thrown(fn as () => void) as RoomError).code;
        expect(code(() => make2({ ...fx.store, worldSeed: make() }))).toBe('bad_config');
        expect(code(() => make2({ ...fx.store, worldEpochMs: make() }))).toBe('bad_config');
        expect(code(() => make2(fx.store, { maxAwake: make() }))).toBe('bad_config');
        expect(code(() => make2(fx.store, { graceMs: make() }))).toBe('bad_config');
        expect(code(() => make2(fx.store, undefined, make() as number))).toBe('bad_config');
        expect(code(() => resolveRoomConfig(make() as number))).toBe('bad_config');
      });
    });
  }
});

describe('R6-4 F28 a handle this room did not issue takes no clock sample', () => {
  it('Z11: a live session of a second room passed to handleFrame and handleDisconnected changes nothing', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const other = makeFixture();
    try {
      const theirs = other.character(1, 'Ann');
      const foreign = other.connect(1);
      fx.clock.forceWall(Number.NaN);
      const reads = [fx.clock.wallReads, fx.clock.monoReads];
      expect(() => fx.room.handleFrame(foreign.session, hello(ann.id))).not.toThrow();
      expect(() => fx.room.handleFrame(foreign.session, hello(theirs.id))).not.toThrow();
      expect(() => fx.room.handleDisconnected(foreign.session)).not.toThrow();
      expect([fx.clock.wallReads, fx.clock.monoReads]).toEqual(reads);
      fx.clock.forceWall(undefined);
      expect(fx.room.awakeCount).toBe(0);
      expect(other.room.awakeCount).toBe(0);
      expect(fx.store.getCharacter(ann.id)!.state).toBe(CharacterState.asleep);
      expect(foreign.session.state).toBe('awaiting');
      expect(foreign.sink.messages).toEqual([]);
      expect(foreign.sink.closed).toBe(0);
    } finally {
      other.close();
    }
  });

  it('control: a handle this room issued, whose connect is still queued, works after its connect job', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const bob = fx.character(2, 'Bob');
    const trigger = fx.join(1, ann.id);
    let late: Handle | undefined;
    let seen = 0;
    trigger.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      late = fx.connect(2);
      late.session.receive(hello(bob.id));
      late.session.disconnected();
    };
    trigger.session.receive(ping(1));
    expect(late!.sink.types()).toContain('WELCOME');
    expect(fx.room.awakeById.get(bob.id)!.session).toBeUndefined();
  });
});

describe('R6-5 survivors', () => {
  it('S8: shutdown first, then the cap: every dropped connect is terminal and closed once', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const trigger = fx.join(1, ann.id);
    const dropped: Handle[] = [];
    let seen = 0;
    trigger.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      fx.room.shutdown();
      for (let i = 0; i < 998; i++) trigger.session.receive(ping(i));
      dropped.push(fx.connect(2), fx.connect(3));
    };
    expect((thrown(() => trigger.session.receive(ping(1000))) as RoomError).code).toBe(
      'reentry_limit',
    );
    expect(fx.store.getCharacter(ann.id)!.state).toBe(CharacterState.asleep);
    for (const { session, sink } of dropped) {
      expect(session.state).toBe('closed');
      expect(sink.closed).toBe(1);
      expect(sink.messages).toEqual([]);
    }
    fx.room.shutdown();
    expect(fx.room.registeredSessions.size).toBe(0);
  });

  it('N1: a connect made by a close callback during disposal on a broken clock is dead, no throw, no read', () => {
    build();
    const trigger = fx.join(1, fx.character(1, 'Ann').id);
    let inner: Handle | undefined;
    let innerError: unknown;
    let reads = -1;
    armCap(trigger, () => {
      const dropped = fx.connect(2);
      dropped.sink.onClose = () => {
        fx.clock.forceWall(Number.NaN);
        const before = fx.clock.wallReads + fx.clock.monoReads;
        try {
          inner = fx.connect(3);
        } catch (error) {
          innerError = error;
        }
        reads = fx.clock.wallReads + fx.clock.monoReads - before;
        fx.clock.forceWall(undefined);
      };
    });
    thrown(() => trigger.session.receive(ping(1000)));
    expect(innerError).toBeUndefined();
    expect(reads).toBe(0);
    expect(inner!.session.state).toBe('closed');
    expect(inner!.sink.closed).toBe(1);
  });

  it('N2: after a capped call the first ordinary connect is live and its HELLO is processed', () => {
    build();
    const trigger = fx.join(1, fx.character(1, 'Ann').id);
    const bob = fx.character(2, 'Bob');
    armCap(trigger, () => fx.connect(3));
    thrown(() => trigger.session.receive(ping(1000)));
    const next = fx.connect(2);
    expect(next.session.state).toBe('awaiting');
    expect(fx.room.registeredSessions.has(next.session)).toBe(true);
    next.session.receive(hello(bob.id));
    expect(next.sink.last('WELCOME').slot).toBe(1);
  });

  it('N4: a checkpoint write error leaves the row dirty; the next checkpoint persists it', () => {
    build();
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    session.receive(moveTo(150.25, 300, 0, 1));
    const real = fx.store.checkpointAwake;
    fx.store.checkpointAwake = () => {
      throw new Error('disk is full');
    };
    fx.clock.advance(5000);
    fx.room.advance(fx.clock.monotonic());
    fx.store.checkpointAwake = real;
    expect(fx.logs.some((l) => l.includes('checkpoint failed: Error: disk is full'))).toBe(true);
    expect(fx.store.getCharacter(c.id)!.x).toBe(150);
    fx.clock.advance(5000);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.store.getCharacter(c.id)!.x).toBeCloseTo(150.25, 1);
  });
});
