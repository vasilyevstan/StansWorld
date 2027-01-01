import { ProtocolError, Motion, quantise } from '@stansworld/protocol';
import { describe, expect, it } from 'vitest';
import { WorldError } from './errors';
import { Nav } from './formats';
import { MoveValidator, type MoveDecision } from './movement';
import { createTestWorld } from './fixture';
import { groundY, isWalkable, loadWorld, navAt, type World } from './sample';
import { BLOCKER_UNDER_DECK, fixtureWorld, NARROW_DECK, worldWith, YAWED_DECK } from './testkit';

// Pinned to the documented values, not imported, so a changed constant fails a test.
const BUCKET_START_M = 0.5;
const BUCKET_CAP_M = 8;
const KICK_AFTER_MS = 5000;

const world = fixtureWorld('a');
const q = quantise;

function validator(x: number, z: number, t = 0): MoveValidator {
  return new MoveValidator(world, { x: q(x), z: q(z), heading: 0 }, t);
}

function move(v: MoveValidator, x: number, z: number, state: number, t: number): MoveDecision {
  return v.move({ x: q(x), z: q(z), heading: 7, state }, t);
}

// Fills the bucket by reporting a walk MOVE in place after a long pause; returns the new time.
function fill(v: MoveValidator, at: number): number {
  const t = at + 10_000;
  const a = v.authority;
  expect(v.move({ ...a, state: Motion.walk }, t)).toEqual({ kind: 'accept' });
  expect(v.bucket).toBe(BUCKET_CAP_M);
  return t;
}

// Moves along a straight line at a speed, one MOVE per 100 ms; returns the decisions.
function travel(
  v: MoveValidator,
  from: [number, number],
  to: [number, number],
  mps: number,
  state: number,
  t0: number,
  maxMs = 60_000,
): { decisions: MoveDecision[]; end: number } {
  const len = Math.hypot(to[0] - from[0], to[1] - from[1]);
  const decisions: MoveDecision[] = [];
  let t = t0;
  for (let s = 0; s * 0.1 * mps < len && t - t0 < maxMs; s++) {
    t += 100;
    const f = Math.min(1, (s + 1) * 0.1 * (mps / len));
    decisions.push(
      move(v, from[0] + (to[0] - from[0]) * f, from[1] + (to[1] - from[1]) * f, state, t),
    );
  }
  return { decisions, end: t };
}

describe('honest play is never corrected (false-positive controls)', () => {
  it('walking at 2.5 m/s for 20 s', () => {
    const v = validator(50, 20);
    const { decisions } = travel(v, [50, 20], [50, 70], 2.5, Motion.walk, 0);
    expect(decisions.length).toBeGreaterThan(190);
    expect(decisions.every((d) => d.kind === 'accept')).toBe(true);
  });

  it('running at 5 m/s and wading at 1.5 m/s', () => {
    const v = validator(20, 20);
    const a = travel(v, [20, 20], [120, 20], 5, Motion.run, 0);
    expect(a.decisions.every((d) => d.kind === 'accept')).toBe(true);
    const w = validator(50, 478);
    const b = travel(w, [50, 478], [50, 484], 1.5, Motion.wade, 0);
    expect(b.decisions.every((d) => d.kind === 'accept')).toBe(true);
  });

  it('one validator through run, wade and run refills by each reported class', () => {
    const v = validator(50, 60);
    expect(move(v, 50.5, 60, Motion.run, 100)).toEqual({ kind: 'accept' });
    expect(v.bucket).toBeCloseTo(0.5 + 0.6 - 0.5, 9);
    expect(move(v, 50.625, 60, Motion.wade, 200)).toEqual({ kind: 'accept' });
    expect(v.bucket).toBeCloseTo(0.6 + 0.18 - 0.125, 9);
    expect(move(v, 51.125, 60, Motion.run, 300)).toEqual({ kind: 'accept' });
    expect(v.bucket).toBeCloseTo(0.655 + 0.6 - 0.5, 9);
  });

  it('a running jump and a fall at run speed', () => {
    const v = validator(20, 40);
    let t = 0;
    let x = 20;
    const kinds: MoveDecision['kind'][] = [];
    const script = [
      Motion.run,
      Motion.run,
      Motion.jump,
      Motion.jump,
      Motion.jump,
      Motion.jump,
      Motion.fall,
      Motion.fall,
      Motion.run,
    ];
    for (const state of script) {
      t += 100;
      x += 0.5;
      kinds.push(move(v, x, 40, state, t).kind);
    }
    expect(kinds.every((k) => k === 'accept')).toBe(true);
  });

  it('running through a 1.5 s stall', () => {
    const v = validator(20, 60);
    const first = travel(v, [20, 60], [30, 60], 5, Motion.run, 0);
    expect(first.decisions.every((d) => d.kind === 'accept')).toBe(true);
    const stalled = move(v, 30 + 7.5, 60, Motion.run, first.end + 1500);
    expect(stalled).toEqual({ kind: 'accept' });
    const more = travel(v, [37.5, 60], [60, 60], 5, Motion.run, first.end + 1500);
    expect(more.decisions.every((d) => d.kind === 'accept')).toBe(true);
  });

  it('spends the path length of each accepted MOVE', () => {
    const v = validator(50, 50);
    expect(v.bucket).toBe(BUCKET_START_M);
    expect(move(v, 50.25, 50, Motion.idle, 100)).toEqual({ kind: 'accept' });
    expect(v.bucket).toBeCloseTo(0.25, 6);
    expect(move(v, 50.75, 50, Motion.idle, 200).kind).toBe('correct');
  });

  it('idle and lie refill nothing; a held bucket is capped at 8 m', () => {
    const v = validator(50, 50);
    move(v, 50, 50, Motion.idle, 60_000);
    move(v, 50, 50, Motion.lie, 120_000);
    expect(v.bucket).toBe(BUCKET_START_M);
    fill(v, 120_000);
    expect(v.bucket).toBe(8);
  });

  it('refills by the class of the reported motion (1.2 x speed)', () => {
    for (const [state, mps] of [
      [Motion.walk, 2.5],
      [Motion.run, 5],
      [Motion.wade, 1.5],
      [Motion.jump, 5],
      [Motion.fall, 5],
    ] as const) {
      const v = validator(50, 50);
      move(v, 50, 50, state, 1000);
      expect(v.bucket).toBeCloseTo(Math.min(8, 0.5 + 1.2 * mps), 9);
    }
  });
});

describe('cheating is corrected', () => {
  it('a teleport gets CORRECT(authoritative position)', () => {
    const v = validator(50, 50);
    const d = move(v, 150, 50, Motion.run, 100);
    expect(d).toEqual({ kind: 'correct', x: q(50), z: q(50), heading: 0, reason: 'overdraft' });
    expect(v.authority).toEqual({ x: q(50), z: q(50), heading: 0 });
  });

  it('2 x run speed (10 m/s) from a full bucket is corrected within 3 s', () => {
    const v = validator(20, 200);
    const t0 = fill(v, 0);
    const { decisions } = travel(v, [20, 200], [120, 200], 10, Motion.run, t0, 3000);
    const firstCorrect = decisions.findIndex((d) => d.kind === 'correct');
    expect(firstCorrect).toBeGreaterThanOrEqual(0);
    expect((firstCorrect + 1) * 100).toBeLessThanOrEqual(3000);
    expect(decisions.slice(0, firstCorrect).every((d) => d.kind === 'accept')).toBe(true);
  });

  it('crossing a wall between two MOVEs is corrected, the same distance beside it is not', () => {
    const v = validator(199, 250);
    const t = fill(v, 0);
    expect(navAt(world.nav, 206, 250)).toBe(Nav.walkable);
    const d = move(v, 206, 250, Motion.run, t + 100);
    expect(d).toMatchObject({ kind: 'correct', reason: 'blocked', x: q(199), z: q(250) });
    const w = validator(199, 250);
    const t2 = fill(w, 0);
    expect(move(w, 199, 257, Motion.run, t2 + 100)).toEqual({ kind: 'accept' });
  });

  it('deep water is rejected, the shallow shore is not', () => {
    const v = validator(50, 478);
    const t = fill(v, 0);
    expect(navAt(world.nav, 50, 485)).toBe(Nav.wade);
    expect(navAt(world.nav, 50, 489)).toBe(Nav.blocked);
    expect(move(v, 50, 484, Motion.wade, t + 100)).toEqual({ kind: 'accept' });
    expect(move(v, 50, 489, Motion.wade, t + 200)).toMatchObject({
      kind: 'correct',
      reason: 'blocked',
    });
    expect(v.authority.z).toBe(q(484));
  });

  it('a position inside a blocked cell is corrected with reason blocked', () => {
    const v = validator(50, 50);
    expect(move(v, 202, 250, Motion.walk, 100)).toMatchObject({
      kind: 'correct',
      reason: 'blocked',
    });
  });

  // Nav cell row 25, column 25 covers x 50 to 52 and z 50 to 52.
  function cornerWorld(blockCell: boolean): World {
    const t = createTestWorld('a');
    if (blockCell) t.nav[25 * 512 + 25] = Nav.blocked;
    return loadWorld(t);
  }

  it('a 1 m path sample that clips one blocked cell corner is corrected (2 m sampling would miss it)', () => {
    for (const blocked of [true, false]) {
      const v = new MoveValidator(cornerWorld(blocked), { x: q(49.5), z: q(51), heading: 0 }, 0);
      fill(v, 0);
      // Samples: 1 m (50.207, 51.707) is inside the cell; 2 m (50.91, 52.41) and the end are not.
      const d = move(v, 51.25, 52.75, Motion.run, 10_000);
      if (blocked) expect(d).toMatchObject({ kind: 'correct', reason: 'blocked' });
      else expect(d).toEqual({ kind: 'accept' });
    }
  });
});

describe('resynchronisation and the 5 s kick', () => {
  function desynced(): { v: MoveValidator; t: number } {
    const v = validator(50, 50);
    expect(move(v, 150, 50, Motion.run, 1000).kind).toBe('correct');
    return { v, t: 1000 };
  }

  it('discards in-flight MOVEs until one lands within 1 m of the authoritative position', () => {
    const { v, t } = desynced();
    expect(v.desynchronised).toBe(true);
    expect(move(v, 151, 50, Motion.run, t + 100)).toEqual({ kind: 'discard' });
    expect(move(v, 60, 50, Motion.run, t + 200)).toEqual({ kind: 'discard' });
    expect(move(v, 51.05, 50, Motion.run, t + 300)).toEqual({ kind: 'discard' });
    expect(v.authority).toEqual({ x: q(50), z: q(50), heading: 0 });
    expect(move(v, 51, 50, Motion.run, t + 400)).toEqual({ kind: 'accept' });
    expect(v.desynchronised).toBe(false);
    expect(v.authority.x).toBe(q(51));
  });

  it('the next in-range MOVE resynchronises even if the client stands still', () => {
    const { v, t } = desynced();
    const bucket = v.bucket;
    expect(move(v, 50, 50, Motion.idle, t + 100)).toEqual({ kind: 'accept' });
    expect(v.desynchronised).toBe(false);
    expect(v.bucket).toBe(bucket);
    expect(move(v, 50, 50, Motion.idle, t + 200)).toEqual({ kind: 'accept' });
    expect(v.bucket).toBe(bucket);
    expect(v.authority).toEqual({ x: q(50), z: q(50), heading: 7 });
    expect(move(v, 50.5, 50, Motion.walk, t + 300)).toEqual({ kind: 'accept' });
  });

  it('discards a resync MOVE whose end point is in a blocked cell and stays desynchronised', () => {
    const v = validator(199.5, 250);
    fill(v, 0);
    expect(move(v, 299.5, 250, Motion.run, 10_000).kind).toBe('correct');
    const bucket = v.bucket;
    // 0.75 m from the authority: in range and affordable, but x 200.25 lies in the wall.
    expect(isWalkable(world, 200.25, 250)).toBe(false);
    expect(move(v, 200.25, 250, Motion.run, 10_100)).toEqual({ kind: 'discard' });
    expect(v.authority).toEqual({ x: q(199.5), z: q(250), heading: 0 });
    expect(v.desynchronised).toBe(true);
    expect(v.bucket).toBe(bucket);
    expect(move(v, 199.5, 250, Motion.run, 10_200)).toEqual({ kind: 'accept' });
  });

  it('discards a resync MOVE that the bucket cannot pay for, and leaves every state untouched', () => {
    const v = validator(50, 50);
    expect(move(v, 50.5, 50, Motion.idle, 100)).toEqual({ kind: 'accept' });
    expect(v.bucket).toBe(0);
    expect(move(v, 51, 50, Motion.idle, 200).kind).toBe('correct');
    expect(v.desynchronised).toBe(true);
    const before = v.authority;
    expect(move(v, 51.5, 50, Motion.idle, 300)).toEqual({ kind: 'discard' });
    expect(v.authority).toEqual(before);
    expect(v.bucket).toBe(0);
    expect(v.desynchronised).toBe(true);
    // The unsynchronised timer still runs from the CORRECT at t = 200.
    expect(v.check(200 + KICK_AFTER_MS - 1)).toBe('ok');
    expect(v.check(200 + KICK_AFTER_MS)).toBe('kick');
  });

  it('accepts a zero-distance resync MOVE with an empty bucket', () => {
    const v = validator(50, 50);
    move(v, 50.5, 50, Motion.idle, 100);
    move(v, 51, 50, Motion.idle, 200);
    expect(move(v, 50.5, 50, Motion.idle, 300)).toEqual({ kind: 'accept' });
    expect(v.bucket).toBe(0);
    expect(v.desynchronised).toBe(false);
  });

  it('accepts a resync MOVE that costs exactly the bucket and discards one epsilon more', () => {
    const corrected = () => {
      const v = validator(199, 250);
      expect(move(v, 150, 250, Motion.idle, 100).kind).toBe('correct');
      expect(v.bucket).toBe(BUCKET_START_M);
      return v;
    };
    const exact = corrected();
    expect(move(exact, 199.5, 250, Motion.idle, 200)).toEqual({ kind: 'accept' });
    expect(exact.bucket).toBe(0);
    expect(exact.desynchronised).toBe(false);
    const over = corrected();
    expect(move(over, 199.515625, 250, Motion.idle, 200)).toEqual({ kind: 'discard' });
    expect(over.bucket).toBe(BUCKET_START_M);
    expect(over.desynchronised).toBe(true);
    expect(over.authority).toEqual({ x: q(199), z: q(250), heading: 0 });
  });

  it('spends exactly the distance of a resync MOVE', () => {
    const v = validator(199, 250);
    const t = fill(v, 0);
    expect(move(v, 150, 250, Motion.idle, t + 100).kind).toBe('correct');
    expect(move(v, 199.75, 250, Motion.idle, t + 200)).toEqual({ kind: 'accept' });
    expect(v.bucket).toBeCloseTo(8 - 0.75, 9);
  });

  it('5 s of desync kicks, 1 ms less does not, and the kick is final', () => {
    const { v, t } = desynced();
    expect(move(v, 150, 50, Motion.run, t + KICK_AFTER_MS - 1)).toEqual({ kind: 'discard' });
    expect(v.check(t + KICK_AFTER_MS - 1)).toBe('ok');
    expect(v.check(t + KICK_AFTER_MS)).toBe('kick');
    expect(move(v, 50, 50, Motion.idle, t + KICK_AFTER_MS + 1)).toEqual({ kind: 'kick' });
    expect(move(v, 50, 50, Motion.idle, t + 2 * KICK_AFTER_MS)).toEqual({ kind: 'kick' });
  });

  it('a MOVE arriving at 5 s kicks even if it is in range', () => {
    const { v, t } = desynced();
    expect(move(v, 50, 50, Motion.idle, t + KICK_AFTER_MS)).toEqual({ kind: 'kick' });
  });

  it('a synchronised client is never kicked however long it is silent', () => {
    const v = validator(50, 50);
    expect(v.check(10 * 60_000)).toBe('ok');
    expect(move(v, 50, 50, Motion.idle, 10 * 60_000)).toEqual({ kind: 'accept' });
  });

  it('a new CORRECT after a resync starts a fresh 5 s from that CORRECT', () => {
    const { v, t } = desynced();
    expect(move(v, 50, 50, Motion.walk, t + 4000)).toEqual({ kind: 'accept' });
    expect(move(v, 150, 50, Motion.run, t + 4100).kind).toBe('correct');
    expect(v.check(t + 4100 + KICK_AFTER_MS - 1)).toBe('ok');
    expect(v.check(t + 4100 + KICK_AFTER_MS)).toBe('kick');
  });
});

describe('input checks', () => {
  it('rejects undefined motion values, reserved state bits and bad fields like the codec', () => {
    const v = validator(50, 50);
    const base = { x: q(50), z: q(50), heading: 0, state: 0 };
    for (const state of [7, 8, 0x80, 0xff]) {
      expect(() => v.move({ ...base, state }, 100)).toThrow(ProtocolError);
    }
    for (const bad of [
      { ...base, state: -1 },
      { ...base, state: 1.5 },
      { ...base, state: 256 },
      { ...base, x: 65536 },
      { ...base, z: -1 },
      { ...base, x: NaN },
      { ...base, heading: 256 },
      { ...base, heading: 0.5 },
    ]) {
      expect(() => v.move(bad, 100)).toThrow(ProtocolError);
    }
    expect(() => v.move({ ...base, state: 9 }, 100)).toThrowError(/reserved_state/);
    expect(() => v.move(base, NaN)).toThrow(WorldError);
    expect(v.authority).toEqual({ x: q(50), z: q(50), heading: 0 });
    expect(v.bucket).toBe(BUCKET_START_M);
  });

  it('rejects an invalid initial authority with the typed error', () => {
    const ok = { x: q(50), z: q(50), heading: 0 };
    for (const bad of [
      { ...ok, x: NaN },
      { ...ok, z: Infinity },
      { ...ok, x: -1 },
      { ...ok, z: 65536 },
      { ...ok, x: 1.5 },
      { ...ok, x: 1e308 },
      { ...ok, heading: 256 },
      { ...ok, heading: -1 },
      { ...ok, heading: 0.5 },
      { x: q(50), z: q(50) } as never,
    ]) {
      expect(() => new MoveValidator(world, bad, 0)).toThrow(WorldError);
    }
    expect(() => new MoveValidator(world, ok, NaN)).toThrow(WorldError);
    expect(() => new MoveValidator(world, { x: 0, z: 65535, heading: 255 }, 0)).not.toThrow();
  });

  it('a clock that runs backwards refills nothing and never lowers the baseline', () => {
    const v = validator(50, 50, 0);
    move(v, 50, 50, Motion.idle, 10_000);
    expect(move(v, 50, 50, Motion.run, 4000)).toEqual({ kind: 'accept' });
    expect(v.bucket).toBe(BUCKET_START_M);
    // 500 ms after the latest timestamp (10 000), not 6500 ms after the stale one.
    expect(move(v, 50, 50, Motion.run, 10_500)).toEqual({ kind: 'accept' });
    expect(v.bucket).toBeCloseTo(0.5 + 1.2 * 5 * 0.5, 9);
    expect(move(v, 53.59375, 50, Motion.run, 10_500)).toMatchObject({ reason: 'overdraft' });
  });

  it('keeps the bucket finite and within 0 to 8 across an extreme clock jump', () => {
    for (const state of [Motion.idle, Motion.run, Motion.walk, Motion.lie]) {
      const v = validator(20, 600, -Number.MAX_VALUE);
      const d = move(v, 470, 600, state, Number.MAX_VALUE);
      expect(d).toMatchObject({ kind: 'correct', reason: 'overdraft' });
      expect(Number.isFinite(v.bucket)).toBe(true);
      expect(v.bucket).toBeGreaterThanOrEqual(0);
      expect(v.bucket).toBeLessThanOrEqual(BUCKET_CAP_M);
      expect(v.authority.x).toBe(q(20));
    }
    const idle = validator(20, 600, -Number.MAX_VALUE);
    move(idle, 20, 600, Motion.idle, Number.MAX_VALUE);
    expect(idle.bucket).toBe(BUCKET_START_M);
    const run = validator(20, 600, -Number.MAX_VALUE);
    move(run, 20, 600, Motion.run, Number.MAX_VALUE);
    expect(run.bucket).toBe(BUCKET_CAP_M);
    const later = validator(20, 600, 0);
    move(later, 20, 600, Motion.idle, Number.MAX_VALUE);
    move(later, 20, 600, Motion.idle, -Number.MAX_VALUE);
    expect(later.bucket).toBe(BUCKET_START_M);
  });

  it('is deterministic: the same inputs give the same decisions', () => {
    const run = () => {
      const v = validator(20, 200);
      const t0 = fill(v, 0);
      return travel(v, [20, 200], [120, 200], 10, Motion.run, t0, 4000).decisions;
    };
    expect(run()).toEqual(run());
  });
});

describe('deck movement', () => {
  it('walks across the jetty and stays on its top', () => {
    const v = validator(300, 468);
    const { decisions } = travel(v, [300, 468], [300, 511], 2.5, Motion.walk, 0);
    expect(decisions.every((d) => d.kind === 'accept')).toBe(true);
    const a = v.authority;
    expect(a.z).toBeGreaterThan(q(509));
    expect(groundY(world, 300, 500)).toBe(2.5);
    expect(isWalkable(world, 300, 500)).toBe(true);
  });

  it('steps off the jetty into deep water are corrected', () => {
    const v = validator(300, 500);
    const t = fill(v, 0);
    expect(move(v, 296, 500, Motion.walk, t + 100)).toMatchObject({
      kind: 'correct',
      reason: 'blocked',
    });
    expect(move(v, 303, 500, Motion.walk, t + 200)).toEqual({ kind: 'discard' });
    expect(move(v, 300, 500, Motion.idle, t + 300)).toEqual({ kind: 'accept' });
    expect(move(v, 297.6, 500, Motion.walk, t + 400)).toEqual({ kind: 'accept' });
  });
});

describe('decks narrower than a nav cell', () => {
  const on = (w: World, x: number, z: number) =>
    new MoveValidator(w, { x: q(x), z: q(z), heading: 0 }, 0);
  const prepared = (w: World, x: number, z: number) => {
    const v = on(w, x, z);
    return { v, t: fill(v, 0) };
  };

  it('walks along the jetty and along a yawed one', () => {
    const w = worldWith([NARROW_DECK]);
    const a = on(w, 299, 490);
    const run = travel(a, [299, 490], [299, 510], 2.5, Motion.walk, 0);
    expect(run.decisions.every((d) => d.kind === 'accept')).toBe(true);
    expect(a.authority.z).toBeGreaterThan(q(509));
    const y = worldWith([YAWED_DECK]);
    const { v, t } = prepared(y, 301, 501);
    expect(move(v, 296.75, 505.25, Motion.run, t + 100)).toEqual({ kind: 'accept' });
    expect(move(v, 301, 501, Motion.run, t + 1600)).toEqual({ kind: 'accept' });
    expect(move(v, 305.25, 496.75, Motion.run, t + 3100)).toEqual({ kind: 'accept' });
  });

  it('accepts the exact footprint edge and corrects a step 0.2 m beside it', () => {
    const w = worldWith([NARROW_DECK]);
    const { v, t } = prepared(w, 299, 500);
    expect(move(v, 298.5, 500, Motion.run, t + 100)).toEqual({ kind: 'accept' });
    expect(move(v, 299.5, 500, Motion.run, t + 200)).toEqual({ kind: 'accept' });
    const side = move(v, 298.296875, 500, Motion.run, t + 300);
    expect(side).toMatchObject({ kind: 'correct', reason: 'blocked', x: q(299.5), z: q(500) });
    const right = prepared(w, 299, 500);
    expect(move(right.v, 299.703125, 500, Motion.run, right.t + 100)).toMatchObject({
      kind: 'correct',
      reason: 'blocked',
    });
  });

  it('corrects a path that steps off sideways, on a straight and on a yawed deck', () => {
    const w = worldWith([NARROW_DECK]);
    const a = prepared(w, 299, 500);
    expect(move(a.v, 297.5, 500, Motion.run, a.t + 100)).toMatchObject({ reason: 'blocked' });
    const b = prepared(w, 299, 500);
    expect(move(b.v, 298.25, 500, Motion.run, b.t + 100)).toMatchObject({ reason: 'blocked' });
    const y = worldWith([YAWED_DECK]);
    const c = prepared(y, 301, 501);
    // Local x 0.7 from the centre: (301 + 0.495, 501 + 0.495), inside the centre's own cell.
    expect(move(c.v, 301.5, 501.5, Motion.run, c.t + 100)).toMatchObject({ reason: 'blocked' });
  });

  it('keeps the deck usable and its surroundings blocked over a blocked cell', () => {
    const w = worldWith([NARROW_DECK], [BLOCKER_UNDER_DECK]);
    const { v, t } = prepared(w, 299, 500);
    expect(move(v, 299, 497, Motion.run, t + 100)).toEqual({ kind: 'accept' });
    expect(move(v, 298.296875, 497, Motion.run, t + 200)).toMatchObject({ reason: 'blocked' });
  });
});
