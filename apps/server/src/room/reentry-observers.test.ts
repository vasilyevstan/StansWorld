import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '@stansworld/protocol';
import { CharacterState } from '../store';
import { RoomError } from './errors';
import { frame, hello, makeFixture, type Fixture, type FixtureOptions } from './kit';

const MONO_MAX = Number.MAX_SAFE_INTEGER;
const SLEEP = frame({ type: 'SLEEP' });
const ACTIVE = frame({ type: 'ACTIVE' });
const ping = (t: number) => frame({ type: 'PING', t });
const bye = (reason: number): ServerMessage => ({ type: 'BYE', reason });
const MALFORMED = Uint8Array.from([0xff, 0xff, 0xff]);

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

describe('F18 a connect dropped at the chain cap is disposed, never left half alive', () => {
  it('its sink is closed once with nothing sent, its handle is terminal and wakes nothing', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const bob = fx.character(2, 'Bob');
    const trigger = fx.join(1, ann.id);
    let dropped: ReturnType<Fixture['connect']> | undefined;
    let seen = 0;
    trigger.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      for (let i = 0; i < 999; i++) trigger.session.receive(ping(i));
      dropped = fx.connect(2);
    };
    const error = thrown(() => trigger.session.receive(ping(1000)));
    expect(error).toBeInstanceOf(RoomError);
    expect((error as RoomError).code).toBe('reentry_limit');
    const { session, sink } = dropped!;
    expect(sink.closed).toBe(1);
    expect(sink.messages).toEqual([]);
    expect(session.state).toBe('closed');
    expect(fx.room.registeredSessions.has(session)).toBe(false);

    const reads = [fx.clock.wallReads, fx.clock.monoReads];
    session.receive(hello(bob.id));
    session.disconnected();
    expect([fx.clock.wallReads, fx.clock.monoReads]).toEqual(reads);
    expect(fx.store.getCharacter(bob.id)!.state).toBe(CharacterState.asleep);
    expect(fx.room.awakeCount).toBe(1);
    expect(sink.closed).toBe(1);
  });
});

describe('F19 a malformed frame does not postpone a due sleep', () => {
  it('at exactly 120000 ms it is BYE(asleep), asleep with that sample’s stamp, slot freed, no grace', () => {
    build();
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    const t0 = fx.clock.now();
    fx.clock.advance(120_000);
    session.receive(MALFORMED);
    expect(sink.types()).toEqual(['WELCOME', 'BYE']);
    expect(sink.messages.at(-1)).toEqual(bye(0));
    expect(sink.closed).toBe(1);
    const row = fx.store.getCharacter(c.id)!;
    expect(row.state).toBe(CharacterState.asleep);
    expect(row.lastActiveAt).toBe(t0 + 120_000);
    expect(fx.room.awakeCount).toBe(0);
    expect(fx.room.slotOccupant(0)).toBeUndefined();
  });

  it('at 119999 ms it stays a quiet close and the grace period starts', () => {
    build();
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    fx.clock.advance(119_999);
    session.receive(MALFORMED);
    expect(sink.types()).toEqual(['WELCOME']);
    expect(sink.closed).toBe(1);
    expect(fx.room.awakeCount).toBe(1);
    fx.clock.advance(14_999);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeCount).toBe(1);
    fx.clock.advance(1);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
  });
});

describe('F20 a discarded advance does not leak into the fallback clock', () => {
  it('after the cap drops advance(120000), a disconnect on a broken clock starts grace', () => {
    build();
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    let seen = 0;
    sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      for (let i = 0; i < 999; i++) session.receive(ping(i));
      fx.room.advance(120_000);
    };
    expect((thrown(() => session.receive(ping(1000))) as RoomError).code).toBe('reentry_limit');
    fx.clock.forceMonotonic(Number.NaN);
    session.disconnected();
    fx.clock.forceMonotonic(undefined);
    expect(fx.room.awakeCount).toBe(1);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.awake);
  });
});

describe('S2 the fallback is the latest valid ingress reading, not the executing sample', () => {
  it('a dropped call read 120000 ms; a disconnect on a broken clock then finds the idle time up', () => {
    build();
    const a = fx.character(1, 'Ann');
    const b = fx.character(2, 'Bob');
    const one = fx.join(1, a.id);
    const two = fx.join(2, b.id);
    fx.clock.advance(119_999);
    let seen = 0;
    two.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      for (let i = 0; i < 999; i++) two.session.receive(ping(i));
      fx.clock.advance(1);
      two.session.receive(ping(5000));
    };
    expect((thrown(() => two.session.receive(ping(1000))) as RoomError).code).toBe('reentry_limit');
    fx.clock.forceMonotonic(Number.NaN);
    one.session.disconnected();
    fx.clock.forceMonotonic(undefined);
    expect(fx.store.getCharacter(a.id)!.state).toBe(CharacterState.asleep);
  });
});

describe('F21 observers cannot interrupt a transition or a flush', () => {
  const brokenLog = () => {
    throw new Error('the logger is broken');
  };

  it('an onAttach that throws, with a logger that throws: the wake commits, WELCOME is delivered, the next job runs', () => {
    let boom = -1;
    build({
      room: {
        log: brokenLog,
        listener: {
          onAttach: (character) => {
            if (character.id === boom) throw new Error('observer failed');
          },
        },
      },
    });
    const ann = fx.character(1, 'Ann');
    const bob = fx.character(2, 'Bob');
    boom = bob.id;
    const trigger = fx.join(1, ann.id);
    let joined: ReturnType<Fixture['connect']> | undefined;
    let seen = 0;
    trigger.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      joined = fx.connect(2);
      joined.session.receive(hello(bob.id));
      trigger.session.receive(ping(2));
    };
    trigger.session.receive(ping(1));
    expect(fx.store.getCharacter(bob.id)!.state).toBe(CharacterState.awake);
    expect(joined!.sink.types()).toEqual(['WELCOME']);
    expect(trigger.sink.types().filter((t) => t === 'PONG')).toHaveLength(2);
  });

  it('an onSleep that throws mid-sleep: database, slot, maps and session all agree, BYE delivered', () => {
    build({
      room: {
        listener: {
          onSleep: () => {
            throw new Error('observer failed');
          },
        },
      },
    });
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    session.receive(SLEEP);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
    expect(fx.room.slotOccupant(0)).toBeUndefined();
    expect(fx.room.awakeById.size + fx.room.awakeByPlayer.size).toBe(0);
    expect(session.state).toBe('closed');
    expect(sink.messages.at(-1)).toEqual(bye(0));
    expect(sink.closed).toBe(1);
  });

  it('an onForget that throws does not reach the caller and is logged', () => {
    const logs: string[] = [];
    build({
      room: {
        log: (message) => logs.push(message),
        listener: {
          onForget: () => {
            throw new Error('observer failed');
          },
        },
      },
    });
    expect(() => fx.room.forget([77])).not.toThrow();
    expect(logs.some((m) => m.includes('observer failed'))).toBe(true);
  });

  it('a logger that throws while a checkpoint fails does not break advance', () => {
    build({ room: { log: brokenLog } });
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    session.receive(ACTIVE);
    const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
    db.exec(
      `CREATE TRIGGER no_save BEFORE UPDATE OF x ON characters WHEN NEW.id = ${c.id}
       BEGIN SELECT RAISE(ABORT, 'disk says no'); END`,
    );
    fx.clock.advance(5000);
    expect(() => fx.room.advance(fx.clock.monotonic())).not.toThrow();
    db.exec('DROP TRIGGER no_save');
    db.close();
  });
});

describe('an error of the outermost operation (not an observer) reaches its caller', () => {
  it('a failing save on SLEEP is thrown by receive', () => {
    build();
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
    db.exec(
      `CREATE TRIGGER no_sleep BEFORE UPDATE OF state ON characters WHEN NEW.id = ${c.id} AND NEW.state = 0
       BEGIN SELECT RAISE(ABORT, 'disk says no'); END`,
    );
    expect(() => session.receive(SLEEP)).toThrow('disk says no');
    db.exec('DROP TRIGGER no_sleep');
    db.close();
  });
});

describe('S1 the live idle deadline saturates at MONO_MAX', () => {
  it('a character active at MONO_MAX - 1 sleeps when the clock reaches MONO_MAX', () => {
    build();
    const c = fx.character(1, 'Ann');
    fx.clock.forceMonotonic(MONO_MAX - 1);
    const { session } = fx.join(1, c.id);
    expect(fx.room.awakeCount).toBe(1);
    fx.clock.forceMonotonic(MONO_MAX);
    session.receive(ACTIVE);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
  });
});

describe('S3 a terminal session leaves the registry before the next queued job runs', () => {
  it('the job queued behind a SLEEP already sees the session gone', () => {
    let observed: boolean | undefined;
    const joined: ReturnType<Fixture['join']>[] = [];
    build({
      room: {
        listener: {
          onForget: () => {
            observed = fx.room.registeredSessions.has(joined[0].session);
          },
        },
      },
    });
    const ann = fx.character(1, 'Ann');
    const bob = fx.character(2, 'Bob');
    const trigger = fx.join(1, ann.id);
    joined.push(fx.join(2, bob.id));
    let seen = 0;
    trigger.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      joined[0].session.receive(SLEEP);
      fx.room.forget([77]);
    };
    trigger.session.receive(ping(1));
    expect(observed).toBe(false);
  });
});
