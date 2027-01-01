import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, quantise, type ServerMessage } from '@stansworld/protocol';
import { CharacterState } from '../store';
import { ClockError, RoomError } from './errors';
import { frame, hello, makeFixture, moveTo, type Fixture } from './kit';

const MONO_MAX = Number.MAX_SAFE_INTEGER;
const SLEEP = frame({ type: 'SLEEP' });
const ACTIVE = frame({ type: 'ACTIVE' });
const ping = (t: number) => frame({ type: 'PING', t });
const bye = (reason: number): ServerMessage => ({ type: 'BYE', reason });

let fx: Fixture;
let forgotten: (readonly number[])[];
beforeEach(() => {
  forgotten = [];
  fx = makeFixture({ room: { listener: { onForget: (ids) => forgotten.push([...ids]) } } });
});
afterEach(() => fx.close());

describe('F11 a terminal session leaves every registry when its last output is delivered', () => {
  it('8 sessions that never say HELLO and 8 active ones that disconnect leave nothing registered', () => {
    const ids = Array.from({ length: 8 }, (_, i) => fx.character(i + 1, `P${i + 1}`).id);
    const silent = Array.from({ length: 8 }, () => fx.connect(20));
    const active = ids.map((id, i) => fx.join(i + 1, id));
    expect(fx.room.registeredSessions.size).toBe(16);

    fx.clock.advance(5000);
    fx.room.advance(fx.clock.monotonic());
    expect(silent.map((s) => s.sink.closed)).toEqual(Array(8).fill(1));
    expect(fx.room.registeredSessions.size).toBe(8);

    for (const a of active) a.session.disconnected();
    expect(fx.room.registeredSessions.size).toBe(0);
    expect(fx.room.awakeCount).toBe(8);

    fx.clock.advance(15_000);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeCount).toBe(0);
    expect(fx.room.registeredSessions.size).toBe(0);
    fx.room.shutdown();
    expect(fx.room.registeredSessions.size).toBe(0);
  });

  it('a terminal session keeps its BYE for one delivery, drops its links and accepts no more work', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    session.receive(SLEEP);
    expect(sink.messages.slice(-1)).toEqual([bye(0)]);
    expect(sink.closed).toBe(1);
    expect(session.character).toBeUndefined();
    expect(fx.room.registeredSessions.size).toBe(0);

    const reads = [fx.clock.wallReads, fx.clock.monoReads];
    fx.clock.forceWall(Number.NaN);
    fx.clock.forceMonotonic(Number.NaN);
    expect(() => session.receive(ping(1))).not.toThrow();
    expect(() => session.receive(SLEEP)).not.toThrow();
    expect(() => session.disconnected()).not.toThrow();
    expect([fx.clock.wallReads, fx.clock.monoReads]).toEqual(reads);
    fx.clock.forceWall(undefined);
    fx.clock.forceMonotonic(undefined);
    expect(sink.messages.slice(-1)).toEqual([bye(0)]);
    expect(sink.closed).toBe(1);
  });
});

describe('F12 the due deadline is applied before EACH record of a frame', () => {
  for (const name of ['RESUME', 'HELLO'] as const) {
    it(`a grace character taken over by ${name}+ACTIVE at 120000 ms: WELCOME, BYE(asleep), ACTIVE ignored`, () => {
      const c = fx.character(1, 'Ann');
      const first = fx.join(1, c.id);
      fx.clock.advance(119_999);
      first.session.disconnected();
      fx.clock.advance(1);
      const next = fx.connect(1);
      next.session.receive(
        frame({ type: name, version: PROTOCOL_VERSION, characterId: c.id }, { type: 'ACTIVE' }),
      );
      expect(next.sink.types()).toEqual(['WELCOME', 'BYE']);
      expect(next.sink.messages[1]).toEqual(bye(0));
      expect(next.sink.closed).toBe(1);
      expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
      fx.room.advance(fx.clock.monotonic());
      expect(fx.room.awakeCount).toBe(0);
    });
  }

  it('ACTIVE at 119999 ms in the same batch still counts', () => {
    const c = fx.character(1, 'Ann');
    const first = fx.join(1, c.id);
    fx.clock.advance(119_998);
    first.session.disconnected();
    fx.clock.advance(1);
    const next = fx.connect(1);
    next.session.receive(
      frame({ type: 'RESUME', version: PROTOCOL_VERSION, characterId: c.id }, { type: 'ACTIVE' }),
    );
    expect(next.sink.types()).toEqual(['WELCOME']);
    fx.clock.advance(119_999);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeCount).toBe(1);
  });
});

describe('F14 one queue, one sample at ingress, calls run in call order', () => {
  it('a connection made inside a callback is not closed by an earlier queued advance(5000)', () => {
    const a = fx.character(1, 'Ann');
    const b = fx.character(2, 'Bob');
    const first = fx.connect(1);
    let later: ReturnType<Fixture['connect']> | undefined;
    first.sink.onSend = () => {
      first.sink.onSend = undefined;
      fx.room.advance(5000);
      later = fx.connect(2);
      later.session.receive(hello(b.id));
    };
    first.session.receive(hello(a.id));
    expect(later).toBeDefined();
    expect(later!.sink.types()).toEqual(['WELCOME']);
    expect(later!.sink.closed).toBe(0);
    expect(fx.store.getCharacter(b.id)!.state).toBe(CharacterState.awake);
  });

  it('a re-entrant MOVE on a bad clock throws ClockError to the callback and changes nothing', () => {
    const c = fx.character(1, 'Ann', 150, 300);
    const { session, sink } = fx.connect(1);
    const errors: unknown[] = [];
    sink.onSend = () => {
      sink.onSend = undefined;
      fx.clock.forceMonotonic(Number.NaN);
      try {
        session.receive(moveTo(150.25, 300, 0, 1));
      } catch (error) {
        errors.push(error);
      }
      fx.clock.forceMonotonic(undefined);
    };
    session.receive(hello(c.id));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ClockError);
    const held = fx.room.awakeById.get(c.id)!;
    expect(held.validator.authority.x).toBe(quantise(150));
    session.receive(moveTo(150.25, 300, 0, 1));
    expect(held.validator.authority.x).toBe(quantise(150.25));
  });

  it('a re-entrant advance on a bad clock throws ClockError to the callback, not into the log', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.connect(1);
    const errors: unknown[] = [];
    sink.onSend = () => {
      sink.onSend = undefined;
      fx.clock.forceWall(Number.NaN);
      try {
        fx.room.advance(5000);
      } catch (error) {
        errors.push(error);
      }
      fx.clock.forceWall(undefined);
    };
    session.receive(hello(c.id));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ClockError);
    expect(fx.logs.filter((l) => /bad clock/.test(l))).toEqual([]);
  });

  it('a terminal session does not throw on a NaN clock (no sample is taken for it)', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    session.receive(SLEEP);
    fx.clock.forceMonotonic(Number.NaN);
    expect(() => session.receive(moveTo(150, 300))).not.toThrow();
    fx.clock.forceMonotonic(undefined);
  });

  it('calls made from a send callback run after the delivery, in call order (FIFO)', () => {
    const c = fx.character(1, 'Ann');
    const d = fx.character(2, 'Bob');
    const probe = fx.join(2, d.id);
    probe.sink.clear();
    const main = fx.connect(1);
    main.sink.onSend = () => {
      main.sink.onSend = undefined;
      probe.session.receive(ping(1));
      fx.room.advance(fx.clock.monotonic());
      probe.session.receive(ping(2));
      probe.session.disconnected();
      probe.session.receive(ping(3));
    };
    main.session.receive(hello(c.id));
    const pongs = probe.sink.messages.flatMap((m) => (m.type === 'PONG' ? [m.t] : []));
    expect(pongs).toEqual([1, 2]);
    expect(fx.room.awakeById.get(d.id)?.session).toBeUndefined();
  });

  it('calls made from a close callback run in call order', () => {
    const c = fx.character(1, 'Ann');
    const d = fx.character(2, 'Bob');
    const probe = fx.join(2, d.id);
    probe.sink.clear();
    const main = fx.join(1, c.id);
    main.sink.onClose = () => {
      main.sink.onClose = undefined;
      probe.session.receive(ping(7));
      probe.session.receive(ping(8));
    };
    main.session.receive(SLEEP);
    expect(probe.sink.messages.flatMap((m) => (m.type === 'PONG' ? [m.t] : []))).toEqual([7, 8]);
  });

  it('a shutdown asked for during a takeover runs after it: everything asleep, BYE(restart) once', () => {
    const c = fx.character(1, 'Ann');
    const first = fx.join(1, c.id);
    first.session.disconnected();
    const next = fx.connect(1);
    next.sink.onSend = () => {
      next.sink.onSend = undefined;
      fx.room.shutdown();
    };
    next.session.receive(hello(c.id));
    expect(next.sink.types()).toEqual(['WELCOME', 'BYE']);
    expect(next.sink.messages[1]).toEqual(bye(3));
    expect(next.sink.closed).toBe(1);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('a connect inside the BYE(restart) delivery of a shutdown is refused with BYE(restart)', () => {
    const c = fx.character(1, 'Ann');
    const d = fx.character(2, 'Bob');
    const main = fx.join(1, c.id);
    let late: ReturnType<Fixture['connect']> | undefined;
    main.sink.onSend = () => {
      main.sink.onSend = undefined;
      late = fx.connect(2);
      late.session.receive(hello(d.id));
    };
    fx.room.shutdown();
    expect(late!.sink.messages).toEqual([bye(3)]);
    expect(fx.store.getCharacter(d.id)!.state).toBe(CharacterState.asleep);
  });
});

describe('F15 the chain cap is checked before an operation, never between it and its flush', () => {
  const chain = (count: number) => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.connect(1);
    let seen = 0;
    sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG')) return;
      seen += 1;
      if (seen < count) session.receive(ping(seen));
      else session.receive(SLEEP);
    };
    session.receive(hello(c.id));
    return { c, session, sink, start: () => session.receive(ping(0)) };
  };

  it('1000 chained PONGs then a SLEEP: stops, throws reentry_limit, ends awake and flushed', () => {
    const { c, session, sink, start } = chain(1000);
    let thrown: unknown;
    try {
      start();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RoomError);
    expect((thrown as RoomError).code).toBe('reentry_limit');
    expect(session.pending).toBe(false);
    expect(session.state).toBe('active');
    expect(sink.closed).toBe(0);
    expect(sink.events.at(-1)).toBe('send');
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.awake);
    expect(fx.room.awakeCount).toBe(1);
    sink.onSend = undefined;
    session.receive(SLEEP);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
  });

  it('999 chained operations after the first fit under the cap; the SLEEP at the end is executed', () => {
    const { c, sink, start } = chain(999);
    expect(start).not.toThrow();
    expect(sink.closed).toBe(1);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
  });
});

describe('F16 a deferred call does not keep the caller’s buffers', () => {
  it('a frame buffer reused by the callback after the call does not change the queued frame', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.connect(1);
    expect(ACTIVE.length).toBe(SLEEP.length);
    sink.onSend = () => {
      sink.onSend = undefined;
      const buffer = Uint8Array.from(ACTIVE);
      session.receive(buffer);
      buffer.set(SLEEP);
    };
    session.receive(hello(c.id));
    expect(session.state).toBe('active');
    expect(fx.room.awakeCount).toBe(1);
  });

  it('an id array mutated after forget() returned forwards the ids it had at the call', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.connect(1);
    const ids = [23];
    sink.onSend = () => {
      sink.onSend = undefined;
      fx.room.forget(ids);
      ids[0] = 2 ** 53;
    };
    session.receive(hello(c.id));
    expect(forgotten).toEqual([[23]]);
  });
});

describe('last_active_at never moves backwards while a character is awake', () => {
  it('a sleep after a backwards wall step keeps the later stamp', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    fx.clock.advance(1000);
    session.receive(ACTIVE);
    const stamp = fx.room.awakeById.get(c.id)!.lastActiveAt;
    fx.clock.set(stamp - 600_000);
    session.receive(SLEEP);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
    expect(fx.store.getCharacter(c.id)!.lastActiveAt).toBe(stamp);
  });

  it('a takeover after a backwards wall step keeps the stamp', () => {
    const c = fx.character(1, 'Ann');
    const first = fx.join(1, c.id);
    fx.clock.advance(1000);
    first.session.receive(ACTIVE);
    const stamp = fx.room.awakeById.get(c.id)!.lastActiveAt;
    first.session.disconnected();
    fx.clock.set(stamp - 600_000);
    fx.join(1, c.id);
    expect(fx.room.awakeById.get(c.id)!.lastActiveAt).toBe(stamp);
  });
});

describe('an error of the outermost operation reaches its caller', () => {
  it('forget with a listener that throws', () => {
    const boom = new Error('listener failed');
    fx.close();
    fx = makeFixture({
      room: {
        listener: {
          onForget: () => {
            throw boom;
          },
        },
      },
    });
    expect(() => fx.room.forget([77])).toThrow(boom);
  });
});

describe('F17 every deadline saturates at the end of the representable clock', () => {
  it('a grace that starts near MONO_MAX ends at MONO_MAX, never beyond what any sample can reach', () => {
    const c = fx.character(1, 'Ann');
    fx.clock.forceMonotonic(MONO_MAX - 1000);
    const { session } = fx.join(1, c.id);
    session.disconnected();
    expect(fx.room.awakeCount).toBe(1);
    fx.clock.forceMonotonic(MONO_MAX);
    fx.room.advance(MONO_MAX);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
    expect(fx.room.awakeCount).toBe(0);
    expect(fx.room.registeredSessions.size).toBe(0);
  });

  it('at MONO_MAX the HELLO deadline is due at once', () => {
    const c = fx.character(1, 'Ann');
    fx.clock.forceMonotonic(MONO_MAX);
    const { session, sink } = fx.connect(1);
    session.receive(hello(c.id));
    expect(sink.messages).toEqual([]);
    expect(sink.closed).toBe(1);
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
  });
});
