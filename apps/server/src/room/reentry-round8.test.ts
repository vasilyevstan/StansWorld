import { afterEach, describe, expect, it } from 'vitest';
import { encodeServerFrame, type ServerMessage } from '@stansworld/protocol';
import { CharacterState } from '../store';
import {
  expectQuiet,
  frame,
  hello,
  makeFixture,
  moveTo,
  type Fixture,
  type FixtureOptions,
} from './kit';
import type { Room } from './room';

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

const poisonA: ServerMessage = { type: 'PONG', t: 2 ** 40, serverTime: 1 };
const errorOf = (message: ServerMessage): string => {
  try {
    encodeServerFrame([message]);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('the encoder accepted a message it must refuse');
};

// A message the encoder cannot read: reading `t` throws the value, whatever it is.
const throwing = (value: unknown): ServerMessage =>
  ({
    type: 'PONG',
    serverTime: 1,
    get t(): number {
      throw value;
    },
  }) as ServerMessage;

// A thrown value whose conversion to text is user code.
const printer = (run: () => string | void): unknown => ({
  [Symbol.toPrimitive]: () => run() ?? 'hostile',
});

describe('R8-1 a thrown value is printed only when the room is quiet', () => {
  // handles: 0 = the mover, 1 = poisoned (first fault), 2 = healthy. The mover's hook queues a
  // connect; its disposal close callback poisons handle 2 with a message that throws `second`.
  const setup = (second: (ctx: { room: () => Room; state: State }) => unknown) => {
    const forgotten: number[][] = [];
    const handles: Handle[] = [];
    const state: State = {};
    build({
      room: {
        listener: {
          onForget: (ids) => forgotten.push([...ids]),
          onMove: () => {
            handles[1].session.queue(poisonA);
            state.late = fx.connect(5);
            state.late.sink.onClose = () =>
              handles[2].session.queue(throwing(second({ room: () => fx.room, state })));
          },
        },
      },
    });
    for (let i = 1; i <= 3; i++) handles.push(fx.join(i, fx.character(i, `P${i}`).id));
    state.loggerId = fx.character(9, 'Log').id;
    const move = () => thrown(() => handles[0].session.receive(moveTo(150.25, 300, 0, 1)));
    return { handles, forgotten, state, move };
  };
  interface State {
    late?: Handle;
    logger?: Handle;
    loggerId?: number;
  }

  it('a printer that connects, sends HELLO and forgets: its calls run as ordinary operations', () => {
    const { handles, forgotten, state, move } = setup(({ state }) =>
      printer(() => {
        const logger = fx.connect(9);
        state.logger = logger;
        logger.session.receive(hello(state.loggerId!));
        fx.room.forget([77]);
      }),
    );
    expect((move() as Error).message).toBe(errorOf(poisonA));
    expect(state.logger!.sink.types()).toContain('WELCOME');
    expect(fx.store.getCharacter(state.loggerId!)!.state).toBe(CharacterState.awake);
    expect(forgotten).toEqual([[77]]);
    expect(fx.room.pendingOperations).toBe(0);
    const messages = state.logger!.sink.messages.length;
    handles[2].session.receive(ping(4));
    fx.room.advance(fx.clock.monotonic());
    expect(state.logger!.sink.messages).toHaveLength(messages);
    expect(forgotten).toEqual([[77]]);
  });

  it('a printer that shuts the room down: the shutdown ran before the call returned', () => {
    const { handles, state, move } = setup(() => printer(() => fx.room.shutdown()));
    expect((move() as Error).message).toBe(errorOf(poisonA));
    expect(fx.room.pendingOperations).toBe(0);
    expect(fx.room.awakeCount).toBe(0);
    expect(fx.room.registeredSessions.size).toBe(0);
    expect(handles.every((h) => h.sink.closed === 1)).toBe(true);
    expect(state.late!.sink.closed).toBe(1);
  });

  it('a printer that throws: the fixed text is logged and the room is quiet', () => {
    const { handles, forgotten, move } = setup(() =>
      printer(() => {
        throw new Error('the printer failed');
      }),
    );
    expect((move() as Error).message).toBe(errorOf(poisonA));
    expect(fx.logs.some((l) => l.includes('second fault') && l.includes('cannot be printed'))).toBe(
      true,
    );
    expect(fx.room.pendingOperations).toBe(0);
    handles[2].session.receive(ping(4));
    fx.room.forget([PROBE]);
    expect(forgotten).toEqual([[PROBE]]);
  });

  it('control: a printer that does nothing', () => {
    const { forgotten, move } = setup(() => printer(() => {}));
    expect((move() as Error).message).toBe(errorOf(poisonA));
    expect(fx.logs.some((l) => l.includes('second fault') && l.endsWith('hostile'))).toBe(true);
    expect(fx.room.pendingOperations).toBe(0);
    expect(forgotten).toEqual([]);
  });
  it.each([undefined, null, 0, ''])(
    'a falsy late fault (%j) is still logged once, and the room stays usable',
    (value) => {
      const { move, state } = setup(() => value);
      expect((move() as Error).message).toBe(errorOf(poisonA));
      expect(fx.logs.filter((l) => l.includes('second fault while disposing'))).toEqual([
        `room: a second fault while disposing the queue: ${String(value)}`,
      ]);
      expect(fx.room.pendingOperations).toBe(0);
      const logger = fx.join(9, state.loggerId!);
      expect(logger.sink.types()).toEqual(['WELCOME']);
    },
  );
});

describe('R8-2 the room hands handlers a private core; its helpers are not public', () => {
  it('bye, addAwake, sleep, markActive, sleepIfDue, mono and wall are not members of a Room', () => {
    build();
    const room = fx.room;
    expect('bye' in room).toBe(false);
    expect('mono' in room).toBe(false);
    expect('wall' in room).toBe(false);
    // Each line must stay a compile error: typecheck fails if a member becomes public again.
    // @ts-expect-error bye is not public
    void room.bye;
    // @ts-expect-error addAwake is not public
    void room.addAwake;
    // @ts-expect-error sleep is not public
    void room.sleep;
    // @ts-expect-error markActive is not public
    void room.markActive;
    // @ts-expect-error sleepIfDue is not public
    void room.sleepIfDue;
    // @ts-expect-error mono is not public
    void room.mono;
    // @ts-expect-error wall is not public
    void room.wall;
  });
});

describe('R8-3 the oracle for stale work has its own control', () => {
  it('a call queued by a sink is visible to pendingOperations until the drain ends', () => {
    build();
    const trigger = fx.join(1, fx.character(1, 'Ann').id);
    const seen: number[] = [];
    let quiet: unknown;
    let once = false;
    trigger.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || once) return;
      once = true;
      fx.room.forget([PROBE]);
      seen.push(fx.room.pendingOperations);
      quiet = thrown(() => expectQuiet(fx.room));
    };
    trigger.session.receive(ping(1));
    expect(seen).toEqual([1]);
    expect((quiet as Error).message).toMatch(/1 operations are still queued/);
    expect(() => expectQuiet(fx.room)).not.toThrow();
  });

  it('counts every queued job: 0, 1, 2, 3 behind a running one, then 0', () => {
    build();
    const trigger = fx.join(1, fx.character(1, 'Ann').id);
    const seen: number[] = [fx.room.pendingOperations];
    let once = false;
    trigger.sink.onSend = (messages) => {
      if (!messages.some((m) => m.type === 'PONG') || once) return;
      once = true;
      for (let i = 0; i < 3; i++) {
        fx.room.forget([PROBE + i]);
        seen.push(fx.room.pendingOperations);
      }
    };
    trigger.session.receive(ping(1));
    seen.push(fx.room.pendingOperations);
    expect(seen).toEqual([0, 1, 2, 3, 0]);
  });
});
