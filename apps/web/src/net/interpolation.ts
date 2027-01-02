import { Motion, TICK_MS, serverTick, tickToMs, unwrapTick } from '@stansworld/protocol';
import {
  BLEND_TAU_MS,
  EXTRAPOLATE_MAX_MS,
  MAX_EXTRAPOLATION_SPEED_MPS,
  MAX_SNAPSHOTS,
  RENDER_DELAY_MS,
  SNAP_DISTANCE_M,
} from './constants';

// Pure functions for drawing remote players in the past. Positions are metres, `heading` is the
// wire byte (0 to 255, a full turn), `t` is server milliseconds.
export interface Pose {
  x: number;
  z: number;
  heading: number;
  state: number;
}

export interface Snapshot extends Pose {
  t: number;
}

export type SampleMode = 'before' | 'interpolated' | 'extrapolated' | 'held';

export interface Sample extends Pose {
  mode: SampleMode;
}

// The server time of an UPDATE's tick byte: unwrapped against the synchronised current tick.
export function stampToServerMs(serverNowMs: number, tickByte: number): number {
  return tickToMs(unwrapTick(serverTick(serverNowMs), tickByte));
}

// The server time a remote player is drawn at.
export function renderTimeMs(serverNowMs: number): number {
  return serverNowMs - RENDER_DELAY_MS;
}

// Shortest-arc interpolation of a heading byte (256 steps make a turn); the result is in [0, 256).
export function lerpHeading(a: number, b: number, f: number): number {
  const d = ((((b - a + 128) % 256) + 256) % 256) - 128;
  return (((a + d * f) % 256) + 256) % 256;
}

// Adds a snapshot, keeping the buffer ordered by time. One that is older than the newest is
// dropped (an out-of-order stamp), one with the same time replaces it.
export function pushSnapshot(buffer: Snapshot[], snapshot: Snapshot, max = MAX_SNAPSHOTS): void {
  const last = buffer[buffer.length - 1];
  if (last && snapshot.t < last.t) return;
  if (last && snapshot.t === last.t) buffer[buffer.length - 1] = snapshot;
  else buffer.push(snapshot);
  if (buffer.length > max) buffer.splice(0, buffer.length - max);
}

const standing = (state: number): boolean => state === Motion.idle || state === Motion.lie;

// Where the player is at `timeMs`:
//  - before the first snapshot: its position (mode before);
//  - between two: a linear blend (interpolated); a mover that stood still at the earlier one
//    holds it until one tick before the later one, so it does not glide over the whole gap;
//  - after the last: the last position moved on by its velocity from the last two snapshots for at
//    most EXTRAPOLATE_MAX_MS (extrapolated), then held at that point (held); a standing player is
//    held. The velocity is capped at MAX_EXTRAPOLATION_SPEED_MPS.
export function sampleAt(buffer: readonly Snapshot[], timeMs: number): Sample | undefined {
  const n = buffer.length;
  if (n === 0) return undefined;
  const first = buffer[0];
  if (timeMs <= first.t) return { ...pose(first), mode: 'before' };
  const last = buffer[n - 1];
  if (timeMs < last.t) {
    let i = 1;
    while (buffer[i].t <= timeMs) i++;
    const a = buffer[i - 1];
    const b = buffer[i];
    const start = standing(a.state) ? Math.max(a.t, b.t - TICK_MS) : a.t;
    const f = timeMs <= start ? 0 : (timeMs - start) / (b.t - start);
    return {
      x: a.x + (b.x - a.x) * f,
      z: a.z + (b.z - a.z) * f,
      heading: lerpHeading(a.heading, b.heading, f),
      state: a.state,
      mode: 'interpolated',
    };
  }
  const base = pose(last);
  if (n < 2 || standing(last.state)) return { ...base, mode: 'held' };
  const prev = buffer[n - 2];
  const gap = last.t - prev.t;
  if (gap <= 0) return { ...base, mode: 'held' };
  let vx = (last.x - prev.x) / gap;
  let vz = (last.z - prev.z) / gap;
  const speed = Math.hypot(vx, vz) * 1000;
  if (speed > MAX_EXTRAPOLATION_SPEED_MPS) {
    const scale = MAX_EXTRAPOLATION_SPEED_MPS / speed;
    vx *= scale;
    vz *= scale;
  }
  const dt = timeMs - last.t;
  const used = Math.min(dt, EXTRAPOLATE_MAX_MS);
  return {
    ...base,
    x: last.x + vx * used,
    z: last.z + vz * used,
    mode: dt <= EXTRAPOLATE_MAX_MS ? 'extrapolated' : 'held',
  };
}

function pose(s: Pose): Pose {
  return { x: s.x, z: s.z, heading: s.heading, state: s.state };
}

export interface Blended {
  pose: Pose;
  snapped: boolean;
}

// Moves the drawn pose toward its target: exponentially (frame-rate independent), or straight onto
// it when there is no drawn pose yet or the error is more than SNAP_DISTANCE_M.
export function blendPose(drawn: Pose | undefined, target: Pose, dtMs: number): Blended {
  if (!drawn || Math.hypot(target.x - drawn.x, target.z - drawn.z) > SNAP_DISTANCE_M) {
    return { pose: pose(target), snapped: true };
  }
  const a = 1 - Math.exp(-Math.max(0, dtMs) / BLEND_TAU_MS);
  return {
    pose: {
      x: drawn.x + (target.x - drawn.x) * a,
      z: drawn.z + (target.z - drawn.z) * a,
      heading: lerpHeading(drawn.heading, target.heading, a),
      state: target.state,
    },
    snapped: false,
  };
}
