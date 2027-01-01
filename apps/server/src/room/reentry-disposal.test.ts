import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { ByeReason } from '@stansworld/protocol';
import { CharacterState } from '../store';
import { ClockError, RoomError } from './errors';
import { frame, hello, makeFixture, moveTo, type Fixture, type FixtureOptions } from './kit';

const SLEEP = frame({ type: 'SLEEP' });
const ACTIVE = frame({ type: 'ACTIVE' });
const ping = (t: number) => frame({ type: 'PING', t });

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

// Arms `trigger` so that its next PONG floods the queue to the cap, then connects once.
const armCap = (trigger: Handle, then: () => void): void => {
  let seen = 0;
  trigger.sink.onSend = (messages) => {
    if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
    for (let i = 0; i < 999; i++) trigger.session.receive(ping(i));
    then();
  };
};

// Every close of a connect made in a close callback connects again, `generations` times.
const chain = (generations: number, player: number, handles: Handle[]): (() => void) => {
  const spawn = (): void => {
    if (handles.length >= generations) return;
    const handle = fx.connect(player);
    handles.push(handle);
    handle.sink.onClose = spawn;
  };
  return spawn;
};

// Right after the throw: every handle made during disposal is terminal, closes once (or is still
// pending past the settle bound, and then is in the registry) and wakes nothing on HELLO.
const assertDisposed = (handles: Handle[], characterId: number): void => {
  expect(handles.length).toBeGreaterThan(50);
  const before = fx.room.awakeCount;
  for (const { session, sink } of [...handles]) {
    expect(session.state).toBe('closed');
    expect(sink.closed).toBeLessThanOrEqual(1);
    if (sink.closed === 0) expect(fx.room.registeredSessions.has(session)).toBe(true);
    session.receive(hello(characterId));
    expect(sink.messages).toEqual([]);
  }
  expect(fx.room.awakeCount).toBe(before);
  expect(fx.store.getCharacter(characterId)!.state).toBe(CharacterState.asleep);
  expect(fx.room.registeredSessions.size).toBeLessThan(handles.length + 2);
};

// Pending closes are flushed by the next operation; once the chain ends the registry drains and
// shutdown closes everything exactly once.
const drainAndShutdown = (live: Handle, handles: Handle[], generations: number): void => {
  for (let i = 0; i < 20; i++) live.session.receive(ping(i));
  fx.room.shutdown();
  expect(handles.length).toBe(generations);
  expect(handles.every((h) => h.sink.closed === 1)).toBe(true);
  expect(fx.room.registeredSessions.size).toBe(0);
};

describe('F23 a connect made while the queue is disposed is a dead handle', () => {
  it('300 generations of connect-in-close: every dead handle wakes nothing, every sink closes once', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const bob = fx.character(2, 'Bob');
    const trigger = fx.join(1, ann.id);
    const handles: Handle[] = [];
    armCap(trigger, chain(300, 2, handles));
    expect((thrown(() => trigger.session.receive(ping(1000))) as RoomError).code).toBe(
      'reentry_limit',
    );
    assertDisposed(handles, bob.id);
    drainAndShutdown(trigger, handles, 300);
  });

  it('the same when the chain is started by a cap during a takeover', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const bob = fx.character(2, 'Bob');
    const first = fx.join(1, ann.id);
    const second = fx.connect(1);
    const handles: Handle[] = [];
    armCap(second, chain(300, 2, handles));
    first.session.disconnected();
    second.session.receive(hello(ann.id));
    expect(second.sink.last('WELCOME').slot).toBe(0);
    expect((thrown(() => second.session.receive(ping(1000))) as RoomError).code).toBe(
      'reentry_limit',
    );
    assertDisposed(handles, bob.id);
    drainAndShutdown(second, handles, 300);
  });

  it('a sink that connects again on every close cannot keep the room busy forever', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const trigger = fx.join(1, ann.id);
    const handles: Handle[] = [];
    let on = true;
    const spawn = (): void => {
      if (!on || handles.length >= 5000) return;
      const handle = fx.connect(2);
      handles.push(handle);
      handle.sink.onClose = spawn;
    };
    armCap(trigger, spawn);
    expect(thrown(() => trigger.session.receive(ping(1000)))).toBeInstanceOf(RoomError);
    on = false;
    expect(handles.length).toBeLessThanOrEqual(101);
    expect(handles.every((h) => h.session.state === 'closed')).toBe(true);
  });

  it('a queued job whose error cannot be printed is flushed and the next call runs', () => {
    const lines: string[] = [];
    build({ room: { log: (m) => lines.push(m) } });
    const a = fx.character(1, 'Ann');
    const one = fx.join(1, a.id);
    const two = fx.join(2, fx.character(2, 'Bob').id);
    let seen = 0;
    two.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      one.session.receive(SLEEP);
    };
    const real = fx.store.sleepCharacter;
    fx.store.sleepCharacter = () => {
      throw unprintable();
    };
    two.session.receive(ping(1));
    fx.store.sleepCharacter = real;
    expect(lines.some((l) => l.includes('a queued operation failed: an error that cannot'))).toBe(
      true,
    );
    two.session.receive(ping(2));
    expect(two.sink.messages.filter((m) => m.type === 'PONG')).toHaveLength(2);
  });

  it('a checkpoint whose error cannot be printed is logged and advance does not throw', () => {
    const lines: string[] = [];
    build({ room: { log: (m) => lines.push(m) } });
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    session.receive(ACTIVE);
    const real = fx.store.checkpointAwake;
    fx.store.checkpointAwake = () => {
      throw unprintable();
    };
    fx.clock.advance(5000);
    expect(() => fx.room.advance(fx.clock.monotonic())).not.toThrow();
    fx.store.checkpointAwake = real;
    expect(lines.some((l) => l.includes('checkpoint failed: an error that cannot'))).toBe(true);
  });

  it('a normal cap disposes siblings and a close-spawned child, in connect order, before the throw', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const trigger = fx.join(1, ann.id);
    const order: string[] = [];
    const made: Handle[] = [];
    armCap(trigger, () => {
      for (const name of ['a', 'b']) {
        const h = fx.connect(2);
        h.sink.onClose = () => {
          order.push(name);
          if (name === 'a') {
            const child = fx.connect(2);
            child.sink.onClose = () => order.push('child');
            made.push(child);
          }
        };
        made.push(h);
      }
    });
    const error = thrown(() => trigger.session.receive(ping(1000))) as RoomError;
    expect(error.code).toBe('reentry_limit');
    expect(order).toEqual(['a', 'b', 'child']);
    expect(made.every((h) => h.sink.closed === 1 && h.sink.messages.length === 0)).toBe(true);
  });

  it('a dropped handle closes quietly in a room that is already stopped', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const trigger = fx.join(1, ann.id);
    let dropped: Handle | undefined;
    armCap(trigger, () => {
      fx.room.shutdown();
      dropped = fx.connect(2);
    });
    expect(thrown(() => trigger.session.receive(ping(1000)))).toBeInstanceOf(RoomError);
    expect(dropped!.sink.closed).toBe(1);
    expect(dropped!.sink.messages).toEqual([]);
    expect(dropped!.session.state).toBe('closed');
  });

  it('a bad-clock shutdown saves the raw wall stamp of the dropped call', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const trigger = fx.join(1, ann.id);
    let stamp = 0;
    armCap(trigger, () => {
      fx.clock.advance(7_000);
      stamp = fx.clock.now();
      trigger.session.receive(ping(5000));
    });
    expect(thrown(() => trigger.session.receive(ping(1000)))).toBeInstanceOf(RoomError);
    fx.clock.forceMonotonic(Number.NaN);
    fx.room.shutdown();
    fx.clock.forceMonotonic(undefined);
    expect(fx.store.getCharacter(ann.id)!.lastActiveAt).toBe(stamp);
  });

  it('a throwing logger at the cap still yields reentry_limit', () => {
    build({
      room: {
        log: () => {
          throw new Error('log is broken');
        },
      },
    });
    const ann = fx.character(1, 'Ann');
    const trigger = fx.join(1, ann.id);
    armCap(trigger, () => fx.connect(2));
    expect((thrown(() => trigger.session.receive(ping(1000))) as RoomError).code).toBe(
      'reentry_limit',
    );
  });

  it('frame() ignores a session the room does not track', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const trigger = fx.join(1, ann.id);
    let late: Handle | undefined;
    armCap(trigger, () => {
      late = fx.connect(2);
      late.sink.onClose = () => late!.session.receive(hello(ann.id));
    });
    thrown(() => trigger.session.receive(ping(1000)));
    expect(late!.sink.messages).toEqual([]);
    expect(fx.room.awakeCount).toBe(1);
  });
});

const unprintable = (): unknown => Object.create(null);

describe('F24 an unprintable thrown value cannot break a transition', () => {
  const hooks = ['onMove', 'onProfile', 'onAttach', 'onForget', 'onSleep'] as const;

  for (const name of hooks) {
    it(`${name} throwing Object.create(null): the SLEEP completes and the next operation runs`, () => {
      build({
        room: {
          listener: {
            [name]: () => {
              throw unprintable();
            },
          },
        },
      });
      const c = fx.character(1, 'Ann');
      const { session, sink } = fx.join(1, c.id);
      fx.room.forget([999]);
      session.receive(moveTo(150.25, 300, 0, 1));
      session.receive(frame({ type: 'RENAME', name: 'Anna' }));
      session.receive(SLEEP);
      expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
      expect(fx.room.slotOccupant(0)).toBeUndefined();
      expect(sink.messages.at(-1)).toEqual({ type: 'BYE', reason: 0 });
      expect(sink.closed).toBe(1);
      const other = fx.join(2, fx.character(2, 'Bob').id);
      other.session.receive(ping(7));
      expect(other.sink.messages.at(-1)).toMatchObject({ type: 'PONG' });
    });
  }

  it('a queued job that throws it is flushed and the next PING is answered', () => {
    build({
      room: {
        listener: {
          onSleep: () => {
            throw unprintable();
          },
        },
      },
    });
    const a = fx.character(1, 'Ann');
    const one = fx.join(1, a.id);
    const two = fx.join(2, fx.character(2, 'Bob').id);
    let seen = 0;
    two.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      one.session.receive(SLEEP);
      two.session.receive(ping(9));
    };
    const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
    db.exec(
      `CREATE TRIGGER no_sleep BEFORE UPDATE OF state ON characters WHEN NEW.id = ${a.id} AND NEW.state = 0
       BEGIN SELECT RAISE(ABORT, 'disk says no'); END`,
    );
    two.session.receive(ping(1));
    db.exec('DROP TRIGGER no_sleep');
    db.close();
    expect(two.sink.messages.filter((m) => m.type === 'PONG')).toHaveLength(2);
    expect(fx.store.getCharacter(a.id)!.state).toBe(CharacterState.awake);
  });

  it('a thrown unprintable value of a queued job is logged with a fixed text', () => {
    const lines: string[] = [];
    build({ room: { log: (m) => lines.push(m), listener: {} } });
    const a = fx.character(1, 'Ann');
    const one = fx.join(1, a.id);
    const two = fx.join(2, fx.character(2, 'Bob').id);
    let seen = 0;
    two.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      one.session.receive(SLEEP);
    };
    const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
    db.exec(
      `CREATE TRIGGER no_sleep BEFORE UPDATE OF state ON characters WHEN NEW.id = ${a.id} AND NEW.state = 0
       BEGIN SELECT RAISE(ABORT, 'disk says no'); END`,
    );
    two.session.receive(ping(1));
    db.exec('DROP TRIGGER no_sleep');
    db.close();
    expect(
      lines.some((l) => l.includes('a queued operation failed') && l.includes('disk says no')),
    ).toBe(true);
    two.session.receive(ping(2));
    expect(two.sink.messages.filter((m) => m.type === 'PONG')).toHaveLength(2);
  });
});

describe('hooks keep their receiver', () => {
  it('a listener hook that reads this sees the listener', () => {
    let seenThis: unknown;
    const listener = {
      tag: 'mine',
      onAttach(this: { tag: string }) {
        seenThis = this.tag;
      },
    };
    build({ room: { listener } });
    fx.join(1, fx.character(1, 'Ann').id);
    expect(seenThis).toBe('mine');
  });
});

describe('reentering observers', () => {
  it('a due idle wins over a malformed frame after a takeover', () => {
    build();
    const c = fx.character(1, 'Ann');
    const a = fx.join(1, c.id);
    fx.clock.advance(10_000);
    a.session.disconnected();
    const b = fx.join(1, c.id);
    fx.clock.advance(110_000);
    b.session.receive(Uint8Array.from([0xff, 0xff, 0xff]));
    expect(b.sink.messages.at(-1)).toEqual({ type: 'BYE', reason: 0 });
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
  });

  for (const name of ['onMove', 'onProfile'] as const) {
    it(`${name} that reenters and throws is logged; the operation and the queued call complete`, () => {
      const errors: string[] = [];
      const held: Handle[] = [];
      build({
        room: {
          log: (m) => errors.push(m),
          listener: {
            [name]: () => {
              held[0].session.receive(ping(42));
              throw new Error('hook failed');
            },
          },
        },
      });
      const c = fx.character(1, 'Ann');
      const joined = fx.join(1, c.id);
      held.push(joined);
      const { session } = joined;
      session.receive(
        name === 'onMove' ? moveTo(150.25, 300, 0, 1) : frame({ type: 'RENAME', name: 'Anna' }),
      );
      expect(errors.some((e) => e.includes(`listener ${name} failed: Error: hook failed`))).toBe(
        true,
      );
      expect(joined.sink.messages.filter((m) => m.type === 'PONG')).toHaveLength(1);
      if (name === 'onProfile') expect(fx.store.getCharacter(c.id)!.name).toBe('Anna');
    });
  }
});

describe('R5b every message the room builds survives an unprintable value', () => {
  const PRINT_FAILED = 'an error that cannot be printed';

  it('a wake whose store write throws one is BYE(unavailable) and the log says so', () => {
    const lines: string[] = [];
    build({ room: { log: (m) => lines.push(m) } });
    const c = fx.character(1, 'Ann');
    fx.store.wakeAtomic = () => {
      throw unprintable();
    };
    const { session, sink } = fx.join(1, c.id);
    expect(sink.messages.at(-1)).toEqual({ type: 'BYE', reason: ByeReason.unavailable });
    expect(sink.closed).toBe(1);
    expect(lines.some((l) => l.includes('was rolled back') && l.includes(PRINT_FAILED))).toBe(true);
    expect(session.state).toBe('closed');
    expect(fx.room.awakeCount).toBe(0);
  });

  it('an edit whose store write throws one is BYE(unavailable) and the character keeps its grace', () => {
    const lines: string[] = [];
    build({ room: { log: (m) => lines.push(m) } });
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    fx.store.updateCharacter = () => {
      throw unprintable();
    };
    session.receive(frame({ type: 'RENAME', name: 'Anna' }));
    expect(sink.messages.at(-1)).toEqual({ type: 'BYE', reason: ByeReason.unavailable });
    expect(lines.some((l) => l.includes('saving an edit') && l.includes(PRINT_FAILED))).toBe(true);
    expect(fx.room.awakeCount).toBe(1);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.awake);
  });

  it('advance with an unprintable argument is a ClockError', () => {
    build();
    expect(() => fx.room.advance(unprintable() as number)).toThrow(ClockError);
  });

  it('forget with an unprintable id is a RangeError', () => {
    build();
    expect(() => fx.room.forget([unprintable() as number])).toThrow(RangeError);
  });
});
