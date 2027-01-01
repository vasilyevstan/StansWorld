import { afterEach, describe, expect, it } from 'vitest';
import { U48_MAX, decodeServerFrame, type ServerMessage } from '@stansworld/protocol';
import { CharacterState } from '../store';
import { ClockError } from './errors';
import { frame, hello, makeFixture, moveTo, playerBytes, resume, type Fixture } from './kit';
import type { Session, Sink } from './session';

const SEEDS = 24;
const STEPS = 300;
const PLAYERS = 6;
const CAP = 3;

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
  closed: boolean;
  byeSeen: boolean;
}

let fx: Fixture | undefined;
afterEach(() => {
  fx?.close();
  fx = undefined;
});

// A seeded random walk over the whole room API with real SQLite and the real codec. Sinks call
// back into the room at random, from inside send and close. Returns the first violated invariant.
function run(seed: number): string | undefined {
  const rng = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)];
  fx = makeFixture({ room: { config: { maxAwake: CAP } } });
  const f = fx;
  const ids: number[] = [];
  for (let p = 1; p <= PLAYERS; p++) {
    ids.push(f.character(p, `P${p}a`, 150, 300).id, f.character(p, `P${p}b`, 160, 300).id);
  }
  const conns: Conn[] = [];
  let violation: string | undefined;
  let depth = 0;
  let step = 0;
  let badClock = false;
  const fail = (what: string) => {
    violation ??= `seed ${seed} step ${step}: ${what}`;
  };

  const safe = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      if (!(error instanceof ClockError && badClock)) fail(`${what} threw ${String(error)}`);
    }
  };

  const connect = (forPlayer?: number): Conn => {
    const player = forPlayer ?? 1 + Math.floor(rng() * PLAYERS);
    const conn = { player, closed: false, byeSeen: false } as Conn;
    const sink: Sink = {
      send: (bytes) => {
        if (conn.closed) fail('a frame was sent after close');
        const messages: ServerMessage[] = decodeServerFrame(bytes);
        if (conn.byeSeen) fail('a message followed a BYE');
        if (messages.some((m) => m.type === 'BYE')) conn.byeSeen = true;
        reenter(conn);
      },
      close: () => {
        conn.closed = true;
        reenter(conn);
      },
    };
    conn.session = f.room.connect(playerBytes(player), sink);
    conns.push(conn);
    return conn;
  };

  const act = (): void => {
    const roll = rng();
    const conn = conns.length === 0 || roll < 0.1 ? connect() : pick(conns);
    const id = rng() < 0.08 ? 999_999 : pick(ids);
    if (roll < 0.3) safe('HELLO', () => conn.session.receive(hello(id)));
    else if (roll < 0.4) safe('RESUME', () => conn.session.receive(resume(id)));
    else if (roll < 0.5) {
      safe('garbage', () =>
        conn.session.receive(
          Uint8Array.from({ length: 1 + Math.floor(rng() * 9) }, () => Math.floor(rng() * 256)),
        ),
      );
    } else if (roll < 0.62) safe('disconnected', () => conn.session.disconnected());
    else if (roll < 0.72) {
      safe('MOVE', () => conn.session.receive(moveTo(150 + rng() * 3, 300 + rng() * 3, 7, 1)));
    } else if (roll < 0.78) {
      safe('SLEEP/ACTIVE', () =>
        conn.session.receive(frame(rng() < 0.5 ? { type: 'SLEEP' } : { type: 'ACTIVE' })),
      );
    } else if (roll < 0.97) {
      const kind = rng();
      if (kind < 0.7) f.clock.advance(Math.floor(rng() * 3000));
      else if (kind < 0.9) f.clock.advance(20_000 + Math.floor(rng() * 200_000));
      else if (kind < 0.93) f.clock.advance(1e9);
      else if (kind < 0.96) f.clock.set(Math.max(0, f.clock.now() - 3_600_000));
      else if (kind < 0.98) f.clock.set(f.clock.now() + 5 * 86_400_000);
      else {
        badClock = true;
        f.clock.forceWall(pick([Number.NaN, -1, 1.5, 2 ** 48]));
      }
      safe('advance', () => f.room.advance(f.clock.monotonic()));
      if (badClock) {
        f.clock.forceWall(undefined);
        badClock = false;
      }
    } else if (roll < 0.985 && step > STEPS - 20) safe('shutdown', () => f.room.shutdown());
  };

  // Called from inside a sink: most often the same player joins another of their characters.
  function reenter(owner: Conn): void {
    if (depth >= 3 || rng() > 0.2) return;
    depth++;
    try {
      const conn = pick(conns);
      const kind = rng();
      if (kind < 0.35) {
        const own = [ids[2 * owner.player - 2], ids[2 * owner.player - 1]];
        const fresh = connect(owner.player);
        safe('reentrant own HELLO', () => fresh.session.receive(hello(pick(own))));
      } else if (kind < 0.45) safe('reentrant HELLO', () => conn.session.receive(hello(pick(ids))));
      else if (kind < 0.55)
        safe('reentrant SLEEP', () => conn.session.receive(frame({ type: 'SLEEP' })));
      else if (kind < 0.7) safe('reentrant disconnect', () => conn.session.disconnected());
      else if (kind < 0.8) {
        const fresh = connect();
        safe('reentrant connect+HELLO', () => fresh.session.receive(hello(pick(ids))));
      } else safe('reentrant advance', () => f.room.advance(f.clock.monotonic() + 1000));
    } finally {
      depth--;
    }
  }

  const lastSeen = new Map<number, number>();
  const check = (): void => {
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
    for (const row of rows) {
      if (
        !Number.isInteger(row.lastActiveAt) ||
        row.lastActiveAt < 0 ||
        row.lastActiveAt > U48_MAX
      ) {
        fail(`last_active_at ${row.lastActiveAt} is not a u48 integer`);
      }
      const before = lastSeen.get(row.id);
      if (before !== undefined && row.state === CharacterState.awake && row.lastActiveAt < before) {
        // Only a wake may stamp an earlier time (after a backwards wall step); an awake row never.
        if (f.room.awakeById.get(row.id)?.lastActiveAt !== row.lastActiveAt)
          fail('last_active_at moved backwards');
      }
      lastSeen.set(row.id, row.lastActiveAt);
    }
  };

  for (step = 0; step < STEPS && !violation; step++) {
    act();
    check();
  }
  fx.close();
  fx = undefined;
  return violation;
}

describe('seeded invariants: real SQLite, real codec, sinks that re-enter the room', () => {
  it(`${SEEDS} seeds of ${STEPS} steps keep every invariant`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) expect(run(seed)).toBeUndefined();
  }, 60_000);
});
