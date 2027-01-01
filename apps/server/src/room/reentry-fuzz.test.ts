import { describe, expect, it } from 'vitest';
import { CharacterState } from '../store';
import { MAX_CHAINED_OPERATIONS, MAX_SETTLE_PASSES } from './config';
import {
  frame,
  hello,
  leaks,
  makeFixture,
  moveTo,
  playerBytes,
  resume,
  spyRefreshSleeper,
} from './kit';
import type { Session, Sink } from './session';

// Class-level evidence for re-entrancy: sinks and the logger that call back into the room (valid and
// random frames, connects, disconnects, advance, forget, shutdown), throw, reconnect forever, and
// hooks that make the encoder fail, all under a sometimes broken clock. After every outermost call,
// whether it returned or threw, the room must still be live, must not have lost or doubled a close,
// and must hold no stale queued work (the registry and session states do not change when the
// recovery call runs). This is a liveness and accounting check, NOT a semantic oracle: a mutant
// that changes what an operation means (for example M3) still passes it; the deterministic tests
// kill those. Thrown values are sometimes hostile (their text conversion re-enters the room or
// throws) when sinks and the `onMove` hook throw; hostile ENCODER faults are configured here but
// not reached in practice, and the hostile disposal-catch path (mutation Z58b) is covered only by
// the deterministic round-8 tests. `pendingOperations` must be zero after each randomized step and
// recovery call. Snapshot comparisons are skipped
// when a dead handle is still pending; the count is printed.

const SEEDS = 500;
const STEPS = 30;
const PLAYERS = 6;
const PROBE_ID = 4242;
const CALLBACK_BOUND = 2 * MAX_CHAINED_OPERATIONS * MAX_SETTLE_PASSES;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Item {
  session: Session;
  sink: { closed: number };
  player: number;
}

// Steps whose before/after snapshot comparison was skipped because a dead handle was still pending.
let steps = 0;
let skipped = 0;
// How often refreshSleeper reached the room, counted by a spy at the room boundary (not beside the
// call sites), split by the two switches: the re-entrant action and the main step.
const refreshes = { action: 0, step: 0 };

function runSeed(seed: number): void {
  const rng = mulberry32(0x5a17c0de ^ seed);
  const int = (n: number): number => Math.floor(rng() * n);
  const chance = (p: number): boolean => rng() < p;
  const items: Item[] = [];
  const sinks: { closed: number }[] = [];
  let chaos = false;
  let callbacks = 0;
  let probes = 0;
  // Set once the helpers exist: the logger re-enters like a sink callback.
  let onLog: () => void = () => {};
  let action: () => void = () => {};

  // A thrown value whose conversion to text is user code: it re-enters the room or throws.
  const hostile = (): unknown => {
    const reenter = chance(0.5);
    return {
      [Symbol.toPrimitive]: () => {
        if (!chaos || callbacks >= CALLBACK_BOUND) return 'hostile';
        callbacks += 1;
        if (!reenter) throw new Error('the printer failed');
        for (let n = 1 + int(2); n > 0; n--) action();
        return 'hostile';
      },
    };
  };

  const f = makeFixture({
    room: {
      log: () => onLog(),
      listener: {
        onForget: (ids) => {
          if (ids.includes(PROBE_ID)) probes += 1;
        },
        onMove: () => {
          if (!chaos || items.length === 0) return;
          const victim = items[int(items.length)].session;
          if (chance(0.2)) victim.queue({ type: 'PONG', t: 2 ** 40, serverTime: 1 });
          // An encoder fault whose own text is produced by a hostile printer.
          if (chance(0.15)) {
            const value = hostile();
            victim.queue({
              type: 'PONG',
              serverTime: 1,
              get t(): number {
                throw value;
              },
            } as never);
          }
          if (chance(0.1)) throw hostile();
        },
      },
    },
  });
  try {
    let inAction = 0;
    spyRefreshSleeper(f.room, () => {
      refreshes[inAction > 0 ? 'action' : 'step'] += 1;
    });
    const charIds = Array.from({ length: PLAYERS }, (_, i) => f.character(i + 1, `P${i + 1}`).id);

    const connectNew = (forever = chance(0.05)): void => {
      const player = 1 + int(PLAYERS);
      const sink = new ChaosSink(forever);
      const session = f.room.connect(playerBytes(player), sink);
      items.push({ session, sink, player });
    };

    const frameOn = (item: Item): void => {
      const id = charIds[item.player - 1];
      const choices: Uint8Array[] = [
        hello(id),
        hello(charIds[int(PLAYERS)]),
        resume(id),
        moveTo(150 + rng() * 2, 300 + rng() * 2, int(256), int(3)),
        frame({ type: 'PING', t: int(1000) }),
        frame({ type: 'ACTIVE' }),
        frame({ type: 'HEARTBEAT' }),
        frame({ type: 'SLEEP' }),
        Uint8Array.from({ length: 1 + int(8) }, () => int(256)),
      ];
      item.session.receive(choices[int(choices.length)]);
    };

    action = (): void => {
      const pick = (): Item | undefined => items[int(items.length)];
      inAction += 1;
      try {
        switch (int(6)) {
          case 0:
            connectNew();
            break;
          case 1:
          case 2: {
            const item = pick();
            if (item) frameOn(item);
            break;
          }
          case 3:
            pick()?.session.disconnected();
            break;
          case 4:
            f.room.advance(f.clock.monotonic() + int(30_000));
            break;
          default:
            if (chance(0.05)) f.room.shutdown();
            else if (chance(0.4)) {
              f.room.refreshSleeper(charIds[int(PLAYERS)]);
            } else f.room.forget([100 + int(50)]);
        }
      } catch {
        // a re-entrant call may be refused or throw: nothing to report to
      }
      inAction -= 1;
    };

    const hook = (site: 'send' | 'close', forever: boolean): void => {
      if (!chaos) return;
      callbacks += 1;
      if (callbacks >= CALLBACK_BOUND) return;
      if (chance(0.3)) for (let n = int(3); n > 0; n--) action();
      if (forever && site === 'close') {
        try {
          connectNew(true);
        } catch {
          // refused
        }
      }
      if (chance(0.08)) throw chance(0.5) ? new Error('chaos') : hostile();
    };

    class ChaosSink implements Sink {
      closed = 0;
      constructor(private readonly forever: boolean) {
        sinks.push(this);
      }
      send(): void {
        hook('send', this.forever);
      }
      close(): void {
        this.closed += 1;
        hook('close', this.forever);
      }
    }

    for (let i = 0; i < 3; i++) connectNew(false);

    // Same budget as the sinks: the logger counts towards the callback cap.
    onLog = () => {
      if (!chaos) return;
      callbacks += 1;
      if (callbacks >= CALLBACK_BOUND) return;
      if (chance(0.3)) for (let n = int(2); n > 0; n--) action();
    };

    const snapshot = (): string =>
      JSON.stringify([
        f.room.awakeCount,
        items.map(({ session, sink }) => [
          f.room.registeredSessions.has(session),
          session.state,
          session.pending,
          sink.closed,
        ]),
      ]);

    for (let step = 0; step < STEPS; step++) {
      if (chance(0.3)) f.clock.advance(int(40_000));
      if (chance(0.04)) {
        if (chance(0.5)) f.clock.forceWall(Number.NaN);
        else f.clock.forceMonotonic(Number.NaN);
      }
      chaos = true;
      callbacks = 0;
      try {
        switch (int(8)) {
          case 0:
            connectNew();
            break;
          case 1:
          case 2:
          case 3: {
            const item = items[int(items.length)];
            if (item) frameOn(item);
            break;
          }
          case 4:
            items[int(items.length)]?.session.disconnected();
            break;
          case 5:
            f.room.advance(f.clock.monotonic() + int(30_000));
            break;
          case 6:
            if (chance(0.4)) {
              f.room.refreshSleeper(charIds[int(PLAYERS)]);
            } else f.room.forget([100 + int(50)]);
            break;
          default:
            if (chance(0.15)) f.room.shutdown();
        }
      } catch {
        // the outermost call may throw: the room must still be live afterwards
      }
      chaos = false;
      f.clock.forceWall(undefined);
      f.clock.forceMonotonic(undefined);

      // The oracle for a "fourth state": the call that just ended (returned or thrown) left nothing
      // queued, before the recovery call could run it.
      expect(f.room.pendingOperations, `step ${step}: work left in the queue`).toBe(0);
      const before = probes;
      // A session still pending (a dead handle left by the settle bound) is closed by this very
      // flush, so the snapshot only has to hold for everything else.
      const settled = items.every(({ session }) => !session.pending);
      const snap = snapshot();
      f.room.forget([PROBE_ID]);
      expect(probes, `step ${step}: the room is not live (forget did not run)`).toBe(before + 1);
      steps += 1;
      if (!settled) skipped += 1;
      if (settled)
        expect(snapshot(), `step ${step}: stale work ran in the recovery call`).toBe(snap);
      expect(f.room.pendingOperations, `step ${step}: the recovery call left work`).toBe(0);
      expect(callbacks, `step ${step}: callbacks`).toBeLessThan(CALLBACK_BOUND);
      for (const sink of sinks)
        expect(sink.closed, `step ${step}: a sink closed twice`).toBeLessThan(2);
      for (const { session, sink } of items) {
        if (f.room.registeredSessions.has(session)) continue;
        expect(session.state, `step ${step}: an unregistered session is not terminal`).toBe(
          'closed',
        );
        if (session.exit !== 'dead') {
          expect(sink.closed, `step ${step}: a session left the registry unclosed`).toBe(1);
        }
      }
    }

    f.room.shutdown();
    f.room.advance(f.clock.monotonic());
    f.room.advance(f.clock.monotonic() + 1);
    expect(leaks(f.room)).toBeUndefined();
    for (const id of charIds) expect(f.store.getCharacter(id)!.state).toBe(CharacterState.asleep);
    for (const { session, sink } of items) {
      if (session.exit !== 'dead') expect(sink.closed).toBe(1);
    }
  } finally {
    f.close();
  }
}

describe('R6-6 re-entrancy fuzz', () => {
  it(`${SEEDS} seeds of chaos sinks, encoder faults and bad clocks keep the room live`, () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SEEDS && failures.length < 10; seed++) {
      try {
        runSeed(seed);
      } catch (error) {
        failures.push(`seed ${seed}: ${(error as Error).message.split('\n')[0]}`);
      }
    }
    console.log(
      `fuzz: ${skipped} of ${steps} snapshot comparisons skipped, refreshes ${refreshes.action} re-entrant + ${refreshes.step} in steps`,
    );
    expect(refreshes.action).toBeGreaterThan(0);
    expect(refreshes.step).toBeGreaterThan(0);
    expect(failures).toEqual([]);
  }, 600_000);
});
