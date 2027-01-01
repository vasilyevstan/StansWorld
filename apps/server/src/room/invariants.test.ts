import { afterEach, describe, expect, it } from 'vitest';
import { U48_MAX, decodeServerFrame, type ServerMessage } from '@stansworld/protocol';
import { CharacterState } from '../store';
import { ClockError } from './errors';
import {
  frame,
  hello,
  makeFixture,
  moveTo,
  playerBytes,
  resume,
  spyRefreshSleeper,
  type Fixture,
} from './kit';
import type { Session, Sink } from './session';

const SEEDS = 24;
const STEPS = 300;
const PLAYERS = 6;
const CAP = 3;
const FORGET_BASE = 100_000;
// How many refreshSleeper calls reached the room, counted at the room boundary (a spy), not beside
// the call sites: removing a call site must fail the run.
let refreshCalls = 0;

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

interface Conn {
  session: Session;
  player: number;
  closes: number;
  byeSeen: boolean;
  known: Set<number>;
}

const seen = { ENTER: 0, LEAVE: 0, SLEEP: 0, UPDATE: 0 };

let fx: Fixture | undefined;
afterEach(() => {
  try {
    fx?.close();
  } catch {
    // the run already reported the leak
  }
  fx = undefined;
});

// A seeded random walk over the whole room API with real SQLite and the real codec. Sinks call
// back into the room at random, from inside send and close; the clock goes backwards, jumps, and
// returns values no clock may return. Returns the first violated invariant.
function run(seed: number): string | undefined {
  const rng = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)];
  const called: number[] = [];
  const executed: number[] = [];
  const woken = new Set<number>();
  let forgets = 0;
  fx = makeFixture({
    room: {
      config: { maxAwake: CAP },
      listener: {
        onForget: (ids) => executed.push(...ids),
        onAttach: (character, _session, kind) => {
          if (kind === 'wake') woken.add(character.id);
          if (rng() < 0.03) throw new Error('observer failed in onAttach');
        },
        onSleep: () => {
          if (rng() < 0.03) throw new Error('observer failed in onSleep');
        },
      },
    },
  });
  const f = fx;
  let runRefreshes = 0;
  spyRefreshSleeper(f.room, () => {
    refreshCalls += 1;
    runRefreshes += 1;
  });
  const ids: number[] = [];
  for (let p = 1; p <= PLAYERS; p++) {
    ids.push(f.character(p, `P${p}a`, 150, 300).id, f.character(p, `P${p}b`, 160, 300).id);
  }
  const conns: Conn[] = [];
  let violation: string | undefined;
  let depth = 0;
  let step = 0;
  let badClock = false;
  const scratch = new Uint8Array(256);
  const fail = (what: string) => {
    violation ??= `seed ${seed} step ${step}: ${what}`;
  };

  const safe = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      if (!(error instanceof ClockError && badClock)) fail(`${what} threw ${String(error)}`);
    } finally {
      // Only a wrapped outermost call (not one made from a sink) must leave the queue empty, returned or thrown; setup, teardown and some invariant calls bypass this check.
      if (depth === 0 && f.room.pendingOperations !== 0) {
        fail(`${what} left ${f.room.pendingOperations} operations queued`);
      }
    }
  };

  // Database, slot table, maps and sessions must agree whenever a sink is called (commit, then
  // notify) and after every step.
  const lastSeen = new Map<number, number>();
  const agree = (): void => {
    const rows = ids.map((id) => f.store.getCharacter(id)!);
    const awake = rows.filter((r) => r.state === CharacterState.awake);
    if (f.room.awakeCount > CAP) fail('more awake characters than the cap');
    if (awake.length !== f.room.awakeCount) fail('database and room disagree on the awake count');
    for (const row of awake) {
      const held = f.room.awakeById.get(row.id);
      if (!held) fail(`character ${row.id} is awake in the database only`);
      else if (f.room.slotOccupant(held.slot) !== held) fail('slot and record disagree');
    }
    const players = new Set(awake.map((r) => Buffer.from(r.playerId).toString('hex')));
    if (players.size !== awake.length) fail('two awake characters of one player');
    const slots = new Set([...f.room.awakeById.values()].map((c) => c.slot));
    if (slots.size !== f.room.awakeCount) fail('two characters share a slot');
    for (const held of f.room.awakeById.values()) {
      const session = held.session;
      if (session && (session.state === 'closed' || session.character !== held)) {
        fail('an awake character points at a dead or foreign session');
      }
    }
    for (const row of rows) {
      if (
        !Number.isInteger(row.lastActiveAt) ||
        row.lastActiveAt < 0 ||
        row.lastActiveAt > U48_MAX
      ) {
        fail(`last_active_at ${row.lastActiveAt} is not a u48 integer`);
      }
      const before = lastSeen.get(row.id);
      // Only a wake stamps the wall time it finds; sleep, takeover and checkpoint never go back.
      if (before !== undefined && row.lastActiveAt < before && !woken.has(row.id)) {
        fail(`last_active_at of ${row.id} moved backwards: ${before} -> ${row.lastActiveAt}`);
      }
      lastSeen.set(row.id, row.lastActiveAt);
    }
  };

  // Every registered session is live or still has output to deliver; links are reciprocal.
  const registry = (): void => {
    for (const session of f.room.registeredSessions) {
      if (session.state === 'closed' && !session.pending) fail('a finished session is registered');
      const held = session.character;
      if (held && (held.session !== session || f.room.awakeById.get(held.id) !== held)) {
        fail('a session and its character do not point at each other');
      }
      if (session.state === 'closed' && held) fail('a terminal session still holds a character');
    }
    for (const held of f.room.awakeById.values()) {
      if (held.session && !f.room.registeredSessions.has(held.session)) {
        fail('an awake character points at an unregistered session');
      }
      if (held.session?.state === 'closed') fail('an awake character holds a terminal session');
      if (f.room.awakeByPlayer.get(held.playerKey) !== held) fail('the player map lost a record');
      if (f.room.slotOccupant(held.slot) !== held) fail('a record is not in its slot');
    }
    // The maps hold exactly the awake records, in both directions.
    if (f.room.awakeByPlayer.size !== f.room.awakeById.size) fail('the player map has extra keys');
    for (const [key, held] of f.room.awakeByPlayer) {
      if (key !== held.playerKey || f.room.awakeById.get(held.id) !== held) {
        fail('the player map holds a key or record the id map does not');
      }
    }
  };

  // The world stream of one client must be self-consistent: ENTER only for a slot it does not know,
  // and LEAVE, SLEEP and UPDATE only for one it does.
  const presenceStream = (conn: Conn, messages: ServerMessage[]): void => {
    for (const m of messages) {
      if (m.type === 'ENTER' || m.type === 'LEAVE' || m.type === 'SLEEP' || m.type === 'UPDATE') {
        seen[m.type] += 1;
      }
      if (m.type === 'ENTER') {
        if (conn.known.has(m.slot)) fail(`ENTER for slot ${m.slot} that the client already knows`);
        conn.known.add(m.slot);
      } else if (m.type === 'LEAVE' || m.type === 'SLEEP') {
        if (!conn.known.delete(m.slot)) fail(`${m.type} for slot ${m.slot} the client never saw`);
      } else if (m.type === 'UPDATE') {
        for (const mover of m.movers) {
          if (!conn.known.has(mover.slot))
            fail(`UPDATE for slot ${mover.slot} the client never saw`);
        }
      }
    }
  };

  const connect = (forPlayer?: number): Conn => {
    const player = forPlayer ?? 1 + Math.floor(rng() * PLAYERS);
    const conn = { player, closes: 0, byeSeen: false, known: new Set<number>() } as Conn;
    // Callbacks only record evidence: nothing here may throw into the sink, whose catch would hide it.
    const record = (check: () => void): void => {
      try {
        check();
      } catch (error) {
        fail(`a sink callback threw ${String(error)}`);
      }
    };
    const sink: Sink = {
      send: (bytes) =>
        record(() => {
          if (conn.closes > 0) fail('a frame was sent after close');
          const messages: ServerMessage[] = decodeServerFrame(bytes);
          if (conn.byeSeen) fail('a message followed a BYE');
          const bye = messages.findIndex((m) => m.type === 'BYE');
          if (bye >= 0 && bye !== messages.length - 1) fail('BYE was not the last message');
          if (bye >= 0) {
            conn.byeSeen = true;
            if (conn.session && conn.session.state !== 'closed')
              fail('BYE delivered by a session that is not closed');
          }
          presenceStream(conn, messages);
          agree();
          if (conn.session?.state === 'closed' && conn.session.character) {
            fail('a terminal session still holds its character when its sink is called');
          }
          reenter(conn);
        }),
      close: () =>
        record(() => {
          conn.closes += 1;
          if (conn.closes > 1) fail('a sink was closed twice');
          // The handle is not assigned yet when connect() closes a session at once.
          if (conn.session && conn.session.state !== 'closed') fail('a live session was closed');
          agree();
          if (conn.session?.character) fail('a closed session still holds its character');
          reenter(conn);
        }),
    };
    conn.session = f.room.connect(playerBytes(player), sink);
    conns.push(conn);
    return conn;
  };

  const forget = (): void => {
    const id = FORGET_BASE + forgets++;
    called.push(id);
    f.room.forget([id]);
  };

  const withBadClock = (fn: () => void): void => {
    if (rng() >= 0.05) return fn();
    badClock = true;
    if (rng() < 0.5) f.clock.forceWall(pick([Number.NaN, Infinity, -1, 1.5, 2 ** 48, 2 ** 53]));
    else f.clock.forceMonotonic(pick([Number.NaN, Infinity, -1, 2 ** 53]));
    try {
      fn();
    } finally {
      f.clock.forceWall(undefined);
      f.clock.forceMonotonic(undefined);
      badClock = false;
    }
  };

  const act = (): void => {
    const roll = rng();
    const conn = conns.length === 0 || roll < 0.1 ? connect() : pick(conns);
    const id = rng() < 0.08 ? 999_999 : pick(ids);
    if (roll < 0.3) withBadClock(() => safe('HELLO', () => conn.session.receive(hello(id))));
    else if (roll < 0.4) {
      withBadClock(() => safe('RESUME', () => conn.session.receive(resume(id))));
    } else if (roll < 0.5) {
      safe('garbage', () =>
        conn.session.receive(
          Uint8Array.from({ length: 1 + Math.floor(rng() * 9) }, () => Math.floor(rng() * 256)),
        ),
      );
    } else if (roll < 0.62) {
      withBadClock(() => safe('disconnected', () => conn.session.disconnected()));
    } else if (roll < 0.72) {
      withBadClock(() =>
        safe('MOVE', () => conn.session.receive(moveTo(150 + rng() * 3, 300 + rng() * 3, 7, 1))),
      );
    } else if (roll < 0.78) {
      safe('SLEEP/ACTIVE', () =>
        conn.session.receive(frame(rng() < 0.5 ? { type: 'SLEEP' } : { type: 'ACTIVE' })),
      );
    } else if (roll < 0.83) {
      // Batched records: a join followed by more records, judged one by one.
      const join = { type: rng() < 0.5 ? 'HELLO' : 'RESUME', version: 1, characterId: id } as const;
      const tail = pick([{ type: 'ACTIVE' }, { type: 'SLEEP' }, { type: 'PING', t: 5 }] as const);
      withBadClock(() => safe('batched', () => conn.session.receive(frame(join, tail))));
    } else if (roll < 0.97) {
      const kind = rng();
      if (kind < 0.7) f.clock.advance(Math.floor(rng() * 3000));
      else if (kind < 0.82) f.clock.advance(20_000 + Math.floor(rng() * 200_000));
      else if (kind < 0.84) f.clock.advance(1e9);
      else if (kind < 0.95) f.clock.set(Math.max(0, f.clock.now() - pick([1000, 60_000, 600_000])));
      else f.clock.set(f.clock.now() + 5 * 86_400_000);
      withBadClock(() => safe('advance', () => f.room.advance(f.clock.monotonic())));
    } else if (roll < 0.985 && step > STEPS - 20) {
      withBadClock(() => safe('shutdown', () => f.room.shutdown()));
    } else if (roll >= 0.985) {
      const id = pick(ids);
      withBadClock(() =>
        safe('refreshSleeper', () => {
          f.room.refreshSleeper(id);
        }),
      );
    }
  };

  // Called from inside a sink. Calls made here are queued by the room and must run in call order.
  function reenter(owner: Conn): void {
    if (depth >= 3 || rng() > 0.25) return;
    depth++;
    try {
      const conn = pick(conns);
      const kind = rng();
      if (kind < 0.3) {
        const own = [ids[2 * owner.player - 2], ids[2 * owner.player - 1]];
        const fresh = connect(owner.player);
        safe('reentrant own HELLO', () => fresh.session.receive(hello(pick(own))));
      } else if (kind < 0.4) safe('reentrant HELLO', () => conn.session.receive(hello(pick(ids))));
      else if (kind < 0.5) {
        safe('reentrant SLEEP', () => conn.session.receive(frame({ type: 'SLEEP' })));
      } else if (kind < 0.6) safe('reentrant disconnect', () => conn.session.disconnected());
      else if (kind < 0.7) {
        const fresh = connect();
        safe('reentrant connect+HELLO', () => fresh.session.receive(hello(pick(ids))));
      } else if (kind < 0.8)
        safe('reentrant advance', () => f.room.advance(f.clock.monotonic() + 1000));
      else if (kind < 0.9) {
        safe('reentrant forgets', () => {
          forget();
          f.room.refreshSleeper(pick(ids));
          forget();
          f.room.refreshSleeper(pick(ids));
          forget();
        });
      } else {
        // One buffer reused for an ACTIVE and then a SLEEP: the queued copy must stay an ACTIVE.
        const first = frame({ type: 'ACTIVE' });
        scratch.set(first);
        safe('reentrant reused buffer', () =>
          conn.session.receive(scratch.subarray(0, first.length)),
        );
        const second = frame({ type: 'SLEEP' });
        scratch.set(second);
      }
    } finally {
      depth--;
    }
  }

  for (step = 0; step < STEPS && !violation; step++) {
    act();
    agree();
    registry();
    woken.clear();
    if (executed.join() !== called.join()) fail('queued operations ran out of call order');
    if (rng() < 0.3 && step % 7 === 0) forget();
  }
  safe('shutdown', () => f.room.shutdown());
  agree();
  if (runRefreshes === 0) fail('the run never reached refreshSleeper');
  if (f.room.registeredSessions.size > 0) fail('sessions registered after shutdown');
  try {
    fx.close();
  } catch (error) {
    fail(String(error));
  }
  fx = undefined;
  return violation;
}

describe('seeded invariants: real SQLite, real codec, sinks that re-enter the room', () => {
  it(`${SEEDS} seeds of ${STEPS} steps keep every invariant`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) expect(run(seed)).toBeUndefined();
    expect(refreshCalls).toBeGreaterThan(0);
    expect(seen.ENTER).toBeGreaterThan(0);
    expect(seen.UPDATE).toBeGreaterThan(0);
    expect(seen.SLEEP).toBeGreaterThan(0);
  }, 60_000);
});
