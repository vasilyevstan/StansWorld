import { forwardOf } from './space';
import type { Prop } from '../world/props';

// The third-person orbit camera as pure functions (world coordinates); the Three.js wrapper is in
// rig.ts. The camera looks at a target 1.0 m above the character's ground from behind, `dist`
// metres away, `pitch` radians above the horizon and `yaw` radians of heading.
export const TARGET_HEIGHT_M = 1.0;
export const MIN_DIST_M = 2;
export const MAX_DIST_M = 8;
export const DEFAULT_DIST_M = 5;
export const PITCH_MIN = -0.15;
export const PITCH_MAX = 1.3;
export const DEFAULT_PITCH = 0.35;
// Above the ground at its own position, and the closest the pull-in ever brings it.
export const GROUND_CLEARANCE_M = 0.3;
export const MIN_PULL_M = 1;
// It stops this far short of the first thing in the way.
export const PULL_MARGIN_M = 0.25;
export const LOOK_RAD_PER_PX = 0.0025;
export const ZOOM_M_PER_WHEEL_PX = 0.005;
const TERRAIN_STEP_M = 0.25;

export interface Orbit {
  yaw: number;
  pitch: number;
  dist: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export const clampPitch = (pitch: number): number => clamp(pitch, PITCH_MIN, PITCH_MAX);
export const clampDist = (dist: number): number => clamp(dist, MIN_DIST_M, MAX_DIST_M);

// Mouse-look: moving right turns the view towards +x; moving down raises the camera (looks down).
export function applyLook(orbit: Orbit, movementX: number, movementY: number): Orbit {
  return {
    yaw: orbit.yaw + movementX * LOOK_RAD_PER_PX,
    pitch: clampPitch(orbit.pitch + movementY * LOOK_RAD_PER_PX),
    dist: orbit.dist,
  };
}

// The wheel: rolling away from the user (positive deltaY) zooms out.
export function applyWheel(orbit: Orbit, deltaY: number): Orbit {
  return { ...orbit, dist: clampDist(orbit.dist + deltaY * ZOOM_M_PER_WHEEL_PX) };
}

export function targetOf(x: number, groundAtXZ: number, z: number): Vec3 {
  return { x, y: groundAtXZ + TARGET_HEIGHT_M, z };
}

// Where the camera wants to be: behind the target along the view, above it by the pitch.
export function wantedPosition(target: Vec3, orbit: Orbit): Vec3 {
  const f = forwardOf(orbit.yaw);
  const flat = Math.cos(orbit.pitch) * orbit.dist;
  return {
    x: target.x - f.x * flat,
    y: target.y + Math.sin(orbit.pitch) * orbit.dist,
    z: target.z - f.z * flat,
  };
}

// The movement intent's forward for a camera yaw (the keys move relative to the view).
export const viewForward = forwardOf;

export interface Obstacles {
  props: readonly Prop[];
  // The walking surface (terrain, decks included) under a point.
  groundAt(x: number, z: number): number;
}

// Segment against a box (slab test in the box's own frame; the deck convention for yaw). Returns
// the entry parameter in [0, 1], 0 when the segment starts inside.
function boxHit(a: Vec3, b: Vec3, box: Extract<Prop, { kind: 'box' }>): number | undefined {
  const cos = Math.cos(box.yaw);
  const sin = Math.sin(box.yaw);
  const local = (p: Vec3) => {
    const dx = p.x - box.centreX;
    const dz = p.z - box.centreZ;
    return { x: dx * cos + dz * sin, y: p.y, z: -dx * sin + dz * cos };
  };
  const p = local(a);
  const q = local(b);
  let t0 = 0;
  let t1 = 1;
  const axes: [number, number, number, number][] = [
    [p.x, q.x - p.x, -box.halfX, box.halfX],
    [p.y, q.y - p.y, box.y0, box.y1],
    [p.z, q.z - p.z, -box.halfZ, box.halfZ],
  ];
  for (const [origin, delta, lo, hi] of axes) {
    if (Math.abs(delta) < 1e-12) {
      if (origin < lo || origin > hi) return undefined;
      continue;
    }
    let near = (lo - origin) / delta;
    let far = (hi - origin) / delta;
    if (near > far) [near, far] = [far, near];
    t0 = Math.max(t0, near);
    t1 = Math.min(t1, far);
    if (t0 > t1) return undefined;
  }
  return t0;
}

function cylinderHit(a: Vec3, b: Vec3, c: Extract<Prop, { kind: 'cylinder' }>): number | undefined {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const dy = b.y - a.y;
  const ox = a.x - c.x;
  const oz = a.z - c.z;
  let t0 = 0;
  let t1 = 1;
  const qa = dx * dx + dz * dz;
  const qc = ox * ox + oz * oz - c.radius * c.radius;
  if (qa < 1e-12) {
    if (qc > 0) return undefined;
  } else {
    const qb = 2 * (ox * dx + oz * dz);
    const disc = qb * qb - 4 * qa * qc;
    if (disc < 0) return undefined;
    const root = Math.sqrt(disc);
    t0 = Math.max(t0, (-qb - root) / (2 * qa));
    t1 = Math.min(t1, (-qb + root) / (2 * qa));
    if (t0 > t1) return undefined;
  }
  if (Math.abs(dy) < 1e-12) {
    if (a.y < c.y0 || a.y > c.y1) return undefined;
  } else {
    let near = (c.y0 - a.y) / dy;
    let far = (c.y1 - a.y) / dy;
    if (near > far) [near, far] = [far, near];
    t0 = Math.max(t0, near);
    t1 = Math.min(t1, far);
    if (t0 > t1) return undefined;
  }
  return t0;
}

// The first thing the segment from `a` to `b` runs into, as a parameter in [0, 1]: a prop or the
// walking surface.
export function segmentHit(a: Vec3, b: Vec3, obstacles: Obstacles): number | undefined {
  let best: number | undefined;
  const take = (t: number | undefined): void => {
    if (t !== undefined && (best === undefined || t < best)) best = t;
  };
  for (const prop of obstacles.props) {
    take(prop.kind === 'box' ? boxHit(a, b, prop) : cylinderHit(a, b, prop));
  }
  const length = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
  const steps = Math.max(1, Math.ceil(length / TERRAIN_STEP_M));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = a.x + (b.x - a.x) * t;
    const z = a.z + (b.z - a.z) * t;
    if (a.y + (b.y - a.y) * t < obstacles.groundAt(x, z)) {
      take((i - 1) / steps);
      break;
    }
  }
  return best;
}

export interface ResolvedCamera {
  position: Vec3;
  distance: number;
  pulledIn: boolean;
  lifted: boolean;
}

// The camera's position: pulled in short of the first obstacle on the way from the target (never
// closer than 1 m), then lifted so it is at least 0.3 m above the ground at its own position.
export function resolveCamera(target: Vec3, orbit: Orbit, obstacles: Obstacles): ResolvedCamera {
  const wanted = wantedPosition(target, orbit);
  const hit = segmentHit(target, wanted, obstacles);
  const total = Math.hypot(wanted.x - target.x, wanted.y - target.y, wanted.z - target.z);
  let distance = total;
  let pulledIn = false;
  if (hit !== undefined) {
    distance = Math.max(MIN_PULL_M, hit * total - PULL_MARGIN_M);
    pulledIn = distance < total;
  }
  const k = total === 0 ? 0 : distance / total;
  const position = {
    x: target.x + (wanted.x - target.x) * k,
    y: target.y + (wanted.y - target.y) * k,
    z: target.z + (wanted.z - target.z) * k,
  };
  const floor = obstacles.groundAt(position.x, position.z) + GROUND_CLEARANCE_M;
  const lifted = position.y < floor;
  if (lifted) position.y = floor;
  return {
    position,
    distance: Math.hypot(position.x - target.x, position.y - target.y, position.z - target.z),
    pulledIn,
    lifted,
  };
}
