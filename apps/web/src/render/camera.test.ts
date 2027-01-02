import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DIST_M,
  DEFAULT_PITCH,
  GROUND_CLEARANCE_M,
  MAX_DIST_M,
  MIN_DIST_M,
  MIN_PULL_M,
  PITCH_MAX,
  PITCH_MIN,
  PULL_MARGIN_M,
  applyLook,
  applyWheel,
  resolveCamera,
  segmentHit,
  targetOf,
  viewForward,
  wantedPosition,
  type Obstacles,
  type Orbit,
} from './camera';
import { onDeck, type Deck } from '@stansworld/world';
import { decksToProps, type Prop } from '../world/props';

const flat = (y: number, props: Prop[] = []): Obstacles => ({ props, groundAt: () => y });
const orbit = (yaw = 0, pitch = DEFAULT_PITCH, dist = DEFAULT_DIST_M): Orbit => ({
  yaw,
  pitch,
  dist,
});

const wall: Prop = {
  kind: 'box',
  role: 'wall',
  centreX: 202,
  centreZ: 250,
  halfX: 2,
  halfZ: 150,
  yaw: 0,
  y0: 2,
  y1: 5,
};

describe('orbit input', () => {
  it('turns right with a positive movementX and looks down with a positive movementY', () => {
    const o = applyLook(orbit(), 100, 100);
    expect(o.yaw).toBeGreaterThan(0);
    expect(o.pitch).toBeGreaterThan(DEFAULT_PITCH);
  });

  it('clamps the pitch at both ends', () => {
    expect(applyLook(orbit(), 0, 1e6).pitch).toBe(PITCH_MAX);
    expect(applyLook(orbit(), 0, -1e6).pitch).toBe(PITCH_MIN);
  });

  it('clamps the distance and zooms out with a positive wheel', () => {
    expect(applyWheel(orbit(), 1e6).dist).toBe(MAX_DIST_M);
    expect(applyWheel(orbit(), -1e6).dist).toBe(MIN_DIST_M);
    expect(applyWheel(orbit(), 100).dist).toBeGreaterThan(DEFAULT_DIST_M);
  });

  it('leaves yaw unbounded (it wraps in the intent)', () => {
    expect(applyLook(orbit(10), 0, 0).yaw).toBe(10);
  });
});

describe('the wanted position', () => {
  it('sits behind the target, above it by the pitch, at the distance', () => {
    const target = targetOf(100, 2, 100);
    const p = wantedPosition(target, orbit(0, 0.5, 5));
    expect(p.z).toBeCloseTo(100 - Math.cos(0.5) * 5, 9);
    expect(p.x).toBeCloseTo(100, 9);
    expect(p.y).toBeCloseTo(3 + Math.sin(0.5) * 5, 9);
    expect(Math.hypot(p.x - 100, p.y - 3, p.z - 100)).toBeCloseTo(5, 9);
  });

  it('follows the yaw: looking along +x puts the camera at -x', () => {
    const p = wantedPosition(targetOf(100, 2, 100), orbit(Math.PI / 2, 0, 5));
    expect(p.x).toBeCloseTo(95, 9);
    expect(p.z).toBeCloseTo(100, 9);
  });

  it('feeds the movement intent the view direction', () => {
    expect(viewForward(Math.PI / 2).x).toBeCloseTo(1, 12);
  });
});

describe('segmentHit', () => {
  it('finds the wall between the target and a camera behind it', () => {
    const t = segmentHit({ x: 206, y: 3, z: 250 }, { x: 196, y: 3, z: 250 }, flat(2, [wall]));
    expect(t).toBeCloseTo(0.2, 6);
  });

  it('misses a wall the segment passes above', () => {
    expect(
      segmentHit({ x: 206, y: 6, z: 250 }, { x: 196, y: 6, z: 250 }, flat(2, [wall])),
    ).toBeUndefined();
  });

  it('honours a box yaw in the deck convention', () => {
    const deck: Prop = {
      kind: 'box',
      role: 'deck',
      centreX: 100,
      centreZ: 100,
      halfX: 10,
      halfZ: 1,
      yaw: Math.PI / 2,
      y0: 0,
      y1: 5,
    };
    // Turned a quarter, its long side runs along z: a segment along z at x = 108 misses it, one at
    // x = 100 hits it (unturned, the two would be the other way round).
    expect(segmentHit({ x: 108, y: 1, z: 90 }, { x: 108, y: 1, z: 110 }, flat(-9, [deck]))).toBe(
      undefined,
    );
    expect(
      segmentHit({ x: 100, y: 1, z: 80 }, { x: 100, y: 1, z: 120 }, flat(-9, [deck])),
    ).toBeCloseTo(0.25, 6);
  });

  it('finds a cylinder and respects its height', () => {
    const capsule: Prop = {
      kind: 'cylinder',
      role: 'capsule',
      x: 100,
      z: 300,
      radius: 1.5,
      y0: 2,
      y1: 4.2,
    };
    expect(
      segmentHit({ x: 90, y: 3, z: 300 }, { x: 110, y: 3, z: 300 }, flat(0, [capsule])),
    ).toBeCloseTo(0.425, 6);
    expect(segmentHit({ x: 90, y: 5, z: 300 }, { x: 110, y: 5, z: 300 }, flat(0, [capsule]))).toBe(
      undefined,
    );
  });

  it('finds the terrain rising in the way', () => {
    const hill: Obstacles = { props: [], groundAt: (x) => (x > 105 ? 10 : 0) };
    const t = segmentHit({ x: 100, y: 3, z: 0 }, { x: 110, y: 3, z: 0 }, hill);
    expect(t).toBeGreaterThan(0.45);
    expect(t).toBeLessThan(0.6);
  });

  it('reports nothing in open air', () => {
    expect(segmentHit({ x: 0, y: 5, z: 0 }, { x: 10, y: 5, z: 0 }, flat(0))).toBeUndefined();
  });
});

describe('resolveCamera', () => {
  it('leaves the wanted position in open country', () => {
    const target = targetOf(100, 2, 100);
    const r = resolveCamera(target, orbit(), flat(2));
    expect(r.pulledIn).toBe(false);
    expect(r.lifted).toBe(false);
    expect(r.distance).toBeCloseTo(DEFAULT_DIST_M, 9);
  });

  it('pulls in against the wall when the camera would be behind it', () => {
    // East of the wall, looking east: the camera wants to be west of it, behind the wall.
    const target = targetOf(205.5, 2, 250);
    const r = resolveCamera(target, orbit(Math.PI / 2, 0.2, 5), flat(2, [wall]));
    expect(r.pulledIn).toBe(true);
    expect(r.position.x).toBeGreaterThan(204);
    expect(r.distance).toBeLessThan(5);
    expect(r.distance).toBeGreaterThanOrEqual(MIN_PULL_M);
  });

  it('stops short of the hit by the margin', () => {
    const target = targetOf(206, 2, 250);
    const r = resolveCamera(target, orbit(Math.PI / 2, 0, 5), flat(2, [wall]));
    // The wall face is 2 m from the target along the ray; it stops 0.25 m before it.
    expect(r.distance).toBeCloseTo(2 - PULL_MARGIN_M, 6);
  });

  it('never comes closer than the minimum, even with the wall at the target', () => {
    const target = targetOf(204.2, 2, 250);
    const r = resolveCamera(target, orbit(Math.PI / 2, 0, 5), flat(2, [wall]));
    expect(r.distance).toBeGreaterThanOrEqual(MIN_PULL_M - 1e-9);
  });

  it('lifts a camera that would be within 0.3 m of the ground', () => {
    const target = targetOf(100, 2, 100);
    const r = resolveCamera(target, orbit(0, PITCH_MIN, 5), flat(2));
    expect(r.lifted).toBe(true);
    expect(r.position.y).toBeCloseTo(2 + GROUND_CLEARANCE_M, 9);
  });

  it('keeps 0.3 m over a rising slope behind the character', () => {
    const slope: Obstacles = { props: [], groundAt: (_x, z) => 2 + Math.max(0, 100 - z) * 0.5 };
    const r = resolveCamera(targetOf(100, 2, 100), orbit(0, 0.1, 6), slope);
    expect(r.position.y).toBeGreaterThanOrEqual(
      slope.groundAt(r.position.x, r.position.z) + GROUND_CLEARANCE_M - 1e-9,
    );
  });
});

describe('the numbers of the brief, as literals', () => {
  it('pitches between -0.15 and 1.3 rad and zooms between 2 and 8 m', () => {
    expect(applyLook(orbit(), 0, 1e6).pitch).toBe(1.3);
    expect(applyLook(orbit(), 0, -1e6).pitch).toBe(-0.15);
    expect(applyWheel(orbit(), 1e6).dist).toBe(8);
    expect(applyWheel(orbit(), -1e6).dist).toBe(2);
  });

  it('stops 0.25 m short of what is in the way, and never nearer than 1 m', () => {
    const wallAt = (x: number) =>
      resolveCamera(targetOf(x, 2, 250), orbit(Math.PI / 2, 0, 5), flat(2, [wall]));
    // the wall face (x = 204) is 2 m from the target at x = 206
    expect(wallAt(206).distance).toBeCloseTo(1.75, 9);
    // 0.2 m from the face the 0.25 m margin would put the camera at the target: 1 m is the floor
    expect(wallAt(204.2).distance).toBeCloseTo(1, 9);
  });

  it('keeps 0.3 m over the ground at its own position', () => {
    const r = resolveCamera(targetOf(100, 2, 100), orbit(0, PITCH_MIN, 5), flat(2));
    expect(r.position.y).toBeCloseTo(2.3, 9);
  });
});

describe('what resolveCamera reports', () => {
  it('is not pulled in when the closest it may come is already where it wanted to be', () => {
    // wanted 1 m away, the wall is 0.2 m away: the result is 1 m, which is not nearer than wanted
    const r = resolveCamera(targetOf(204.2, 2, 250), orbit(Math.PI / 2, 0, 1), flat(2, [wall]));
    expect(r.distance).toBeCloseTo(1, 9);
    expect(r.pulledIn).toBe(false);
  });

  it('reports the distance of the position it returns, after the lift', () => {
    const target = targetOf(100, 2, 100);
    const r = resolveCamera(target, orbit(0, PITCH_MIN, 5), flat(2));
    expect(r.lifted).toBe(true);
    const actual = Math.hypot(r.position.x - 100, r.position.y - target.y, r.position.z - 100);
    expect(r.distance).toBeCloseTo(actual, 9);
    // not the 5 m that was wanted before the lift
    expect(Math.abs(r.distance - 5)).toBeGreaterThan(0.005);
  });
});

describe('segmentHit, exactly', () => {
  it('reports the last free step on a step in the terrain, not the first blocked one', () => {
    const step: Obstacles = { props: [], groundAt: (x) => (x >= 105 ? 10 : 0) };
    // 40 steps of 0.25 m; the ground first blocks at x = 105 (step 20), so the hit is step 19
    expect(segmentHit({ x: 100, y: 3, z: 0 }, { x: 110, y: 3, z: 0 }, step)).toBeCloseTo(
      19 / 40,
      9,
    );
  });

  it('agrees with the world about what a turned deck contains', () => {
    const deck: Deck = {
      centreX: 300,
      centreZ: 492,
      halfX: 2.5,
      halfZ: 20,
      yaw: Math.PI / 6,
      topY: 2.5,
    };
    const [prop] = decksToProps([deck]);
    const obstacles = flat(-9, [prop]);
    let checked = 0;
    for (let x = 270; x <= 330; x += 1.7) {
      for (let z = 470; z <= 515; z += 1.9) {
        // a 2 mm segment through the deck's slab: a hit at 0 exactly when the world says it is on the deck
        const hit = segmentHit({ x, y: 2.4, z }, { x: x + 0.001, y: 2.4, z: z + 0.001 }, obstacles);
        expect(hit !== undefined, `(${x.toFixed(1)}, ${z.toFixed(1)})`).toBe(onDeck(deck, x, z));
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(500);
  });

  it('misses a box that a diagonal segment passes the corner of', () => {
    const box: Prop = {
      kind: 'box',
      role: 'wall',
      centreX: 0,
      centreZ: 0,
      halfX: 2,
      halfZ: 2,
      yaw: 0,
      y0: 0,
      y1: 5,
    };
    // it is inside the x slab for the last third and the z slab for the first third only
    expect(
      segmentHit({ x: -6, y: 1, z: 0 }, { x: 0, y: 1, z: 6 }, flat(-9, [box])),
    ).toBeUndefined();
    // the same box is hit by the diagonal through its middle
    expect(segmentHit({ x: -6, y: 1, z: -6 }, { x: 0, y: 1, z: 0 }, flat(-9, [box]))).toBeCloseTo(
      4 / 6,
      9,
    );
  });
});
