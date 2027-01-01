import { afterEach, describe, expect, it } from 'vitest';
import { encodeServerFrame, type ServerMessage } from '@stansworld/protocol';
import { CharacterState } from '../store';
import { frame, hello, makeFixture, moveTo, type Fixture, type FixtureOptions } from './kit';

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

describe('R7-1 the logger runs in a state where a call is an ordinary new operation', () => {
  const LOGGED = 'a second fault while disposing the queue';

  // handles: 0 = the mover, 1 = poisoned (first fault), 2 = healthy. A connect made by the mover's
  // hook is queued; when it is disposed its close callback poisons handle 2 (second fault).
  const setup = (secondFault: boolean) => {
    const forgotten: number[][] = [];
    const handles: Handle[] = [];
    const lines: string[] = [];
    const state: { late?: Handle; logger?: Handle; loggerId?: number } = {};
    build({
      room: {
        listener: {
          onForget: (ids) => forgotten.push([...ids]),
          onMove: () => {
            handles[1].session.queue(poisonA);
            state.late = fx.connect(5);
            state.late.sink.onClose = () => {
              if (secondFault) handles[2].session.queue(poisonB);
            };
          },
        },
        log: (line) => {
          lines.push(line);
          if (!line.includes(LOGGED)) return;
          const logger = fx.connect(9);
          state.logger = logger;
          logger.session.receive(hello(state.loggerId!));
          fx.room.forget([77]);
        },
      },
    });
    for (let i = 1; i <= 3; i++) handles.push(fx.join(i, fx.character(i, `P${i}`).id));
    state.loggerId = fx.character(9, 'Log').id;
    const move = () => thrown(() => handles[0].session.receive(moveTo(150.25, 300, 0, 1)));
    return { handles, forgotten, lines, state, move };
  };

  it('a connect, a HELLO and a forget made by the logger of a second fault run as ordinary operations', () => {
    const { handles, forgotten, lines, state, move } = setup(true);
    const error = move() as Error;
    expect(lines.some((l) => l.includes(LOGGED) && l.includes(errorOf(poisonB)))).toBe(true);
    expect(error.message).toBe(errorOf(poisonA));
    const logger = state.logger!;
    expect(logger.sink.types()).toContain('WELCOME');
    expect(fx.store.getCharacter(state.loggerId!)!.state).toBe(CharacterState.awake);
    expect(forgotten).toEqual([[77]]);
    expect([...fx.room.registeredSessions].some((s) => s.state === 'closed')).toBe(false);
    expect(state.late!.sink.closed).toBe(1);
    const welcomes = logger.sink.messages.length;
    handles[2].session.receive(ping(4));
    expect(logger.sink.messages).toHaveLength(welcomes);
    expect(logger.sink.messages.filter((m) => m.type === 'WELCOME')).toHaveLength(1);
    expect(forgotten).toEqual([[77]]);
  });

  it('control: without a second fault the logger is never called and the first fault still wins', () => {
    const { forgotten, lines, state, move } = setup(false);
    expect((move() as Error).message).toBe(errorOf(poisonA));
    expect(lines.some((l) => l.includes(LOGGED))).toBe(false);
    expect(state.logger).toBeUndefined();
    expect(forgotten).toEqual([]);
    expect(state.late!.sink.closed).toBe(1);
  });
});

describe('R7-2 handle ownership is checked before the handle is touched', () => {
  it('a foreign handle whose state getter throws, undefined, null and {} are ignored without a clock read', () => {
    build();
    const ann = fx.character(1, 'Ann');
    const other = makeFixture();
    try {
      other.character(1, 'Ann');
      const foreign = other.connect(1);
      const trapped = new Proxy(foreign.session, {
        get(target, key) {
          if (key === 'state') throw new Error('the state of a foreign handle was read');
          return Reflect.get(target, key, target);
        },
      });
      const reads = [fx.clock.wallReads, fx.clock.monoReads];
      for (const handle of [trapped, undefined, null, {}]) {
        const session = handle as never;
        expect(() => fx.room.handleFrame(session, hello(ann.id))).not.toThrow();
        expect(() => fx.room.handleDisconnected(session)).not.toThrow();
      }
      expect([fx.clock.wallReads, fx.clock.monoReads]).toEqual(reads);
      expect(fx.room.awakeCount).toBe(0);
    } finally {
      other.close();
    }
  });
});

describe('R7-3 shutdown with two poisoned sessions', () => {
  it('the first fault is thrown, both sinks close once, nothing stays registered or pending', () => {
    build();
    const a = fx.connect(1);
    const b = fx.connect(2);
    a.session.queue(poisonA);
    b.session.queue(poisonB);
    expect((thrown(() => fx.room.shutdown()) as Error).message).toBe(errorOf(poisonA));
    expect(fx.logs.some((l) => l.includes('second fault') && l.includes(errorOf(poisonB)))).toBe(
      true,
    );
    expect([a.sink.closed, b.sink.closed]).toEqual([1, 1]);
    expect(fx.room.registeredSessions.size).toBe(0);
    expect(a.session.pending || b.session.pending).toBe(false);
    expect(() => fx.room.shutdown()).not.toThrow();
    expect([a.sink.closed, b.sink.closed]).toEqual([1, 1]);
  });
});

describe('R7-4 a queued frame of a session that closed first is not inspected again', () => {
  it('control: a Proxy frame is inspected at ingress only, never at execution', () => {
    build();
    const trigger = fx.join(1, fx.character(1, 'Ann').id);
    const victim = fx.join(2, fx.character(2, 'Bob').id);
    let inspections = 0;
    let atIngress = -1;
    // Not a Uint8Array for the room, so it is queued as it is (not copied) and every inspection of
    // it is one `instanceof` that reaches this trap.
    const proxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          inspections += 1;
          return Object.prototype;
        },
      },
    );
    let seen = 0;
    trigger.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || seen++ > 0) return;
      fx.room.handleDisconnected(victim.session);
      fx.room.handleFrame(victim.session, proxy);
      atIngress = inspections;
    };
    trigger.session.receive(ping(2));
    expect(atIngress).toBeGreaterThan(0);
    expect(inspections).toBe(atIngress);
    expect(victim.session.state).toBe('closed');
  });
});
