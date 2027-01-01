import { Motion, ProtocolError, dequantise } from '@stansworld/protocol';
import { WorldError } from './errors';
import { insideWorld, isWalkable, type World } from './sample';

export const BUCKET_START_M = 0.5;
export const BUCKET_CAP_M = 8;
export const REFILL_FACTOR = 1.2;
export const RESYNC_RADIUS_M = 1;
export const KICK_AFTER_MS = 5000;
export const PATH_SAMPLE_M = 1;
// Elapsed time is bounded before the refill multiplication; a full bucket at the slowest moving
// class (wade) takes 8 / (1.2 x 1.5) = 4.4 s, so the bound never changes a legitimate refill.
export const MAX_REFILL_DT_MS = 10_000;

// Reference speed per motion value (m/s); idle and lie refill nothing, jump and fall use run.
export const MOTION_SPEED_MPS: readonly number[] = [
  0, // idle
  2.5, // walk
  5, // run
  1.5, // wade
  5, // jump
  5, // fall
  0, // lie
];

export interface MoveInput {
  x: number;
  z: number;
  heading: number;
  state: number;
}

export type MoveDecision =
  | { kind: 'accept' }
  | { kind: 'correct'; x: number; z: number; heading: number; reason: 'overdraft' | 'blocked' }
  | { kind: 'discard' }
  | { kind: 'kick' };

export interface Authority {
  x: number;
  z: number;
  heading: number;
}

function checkMove(m: MoveInput): void {
  const u16 = (v: number, what: string) => {
    if (!Number.isInteger(v) || v < 0 || v > 0xffff) {
      throw new ProtocolError('bad_value', `${what} ${v} is outside 0..65535`);
    }
  };
  u16(m.x, 'x');
  u16(m.z, 'z');
  if (!Number.isInteger(m.heading) || m.heading < 0 || m.heading > 0xff) {
    throw new ProtocolError('bad_value', `heading ${m.heading} is outside 0..255`);
  }
  if (!Number.isInteger(m.state) || m.state < 0 || m.state > 0xff) {
    throw new ProtocolError('bad_value', `state ${m.state} is not a byte`);
  }
  if ((m.state & ~0b111) !== 0) {
    throw new ProtocolError(
      'reserved_state',
      `state bits 3-7 must be zero (0x${m.state.toString(16)})`,
    );
  }
  if (m.state > Motion.lie)
    throw new ProtocolError('reserved_state', `motion ${m.state} is undefined`);
}

function checkTime(nowMs: number): void {
  if (!Number.isFinite(nowMs)) throw new WorldError('bad_argument', 'time is not finite');
}

function checkAuthority(a: Authority): void {
  const okU16 = (v: unknown): boolean =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff;
  const okHeading =
    typeof a?.heading === 'number' &&
    Number.isInteger(a.heading) &&
    a.heading >= 0 &&
    a.heading <= 255;
  if (!okU16(a?.x) || !okU16(a?.z) || !okHeading) {
    throw new WorldError('bad_argument', 'initial authority is not a valid quantised position');
  }
}

// Server-side validation of one character's MOVE stream. Positions are quantised u16 steps, as on
// the wire; time is an injected monotonic clock in milliseconds.
export class MoveValidator {
  private readonly world: World;
  private pos: Authority;
  private lastMs: number;
  private bucketM = BUCKET_START_M;
  private desyncSinceMs: number | undefined;
  private kicked = false;

  constructor(world: World, start: Authority, nowMs: number) {
    checkTime(nowMs);
    checkAuthority(start);
    this.world = world;
    this.pos = { ...start };
    this.lastMs = nowMs;
  }

  get authority(): Authority {
    return { ...this.pos };
  }

  get bucket(): number {
    return this.bucketM;
  }

  get desynchronised(): boolean {
    return this.desyncSinceMs !== undefined;
  }

  // Lets a timer enforce the 5 s rule without a MOVE arriving.
  check(nowMs: number): 'ok' | 'kick' {
    checkTime(nowMs);
    if (this.kicked) return 'kick';
    if (this.desyncSinceMs !== undefined && nowMs - this.desyncSinceMs >= KICK_AFTER_MS) {
      this.kicked = true;
      return 'kick';
    }
    return 'ok';
  }

  move(m: MoveInput, nowMs: number): MoveDecision {
    checkMove(m);
    checkTime(nowMs);
    if (this.check(nowMs) === 'kick') return { kind: 'kick' };

    const dt = Math.min(MAX_REFILL_DT_MS, Math.max(0, nowMs - this.lastMs));
    this.lastMs = Math.max(this.lastMs, nowMs);
    const speed = MOTION_SPEED_MPS[m.state];
    if (speed > 0) {
      this.bucketM = Math.min(BUCKET_CAP_M, this.bucketM + (REFILL_FACTOR * speed * dt) / 1000);
    }

    const x0 = dequantise(this.pos.x);
    const z0 = dequantise(this.pos.z);
    const x1 = dequantise(m.x);
    const z1 = dequantise(m.z);
    const dist = Math.hypot(x1 - x0, z1 - z0);

    if (this.desyncSinceMs !== undefined) {
      if (dist > RESYNC_RADIUS_M || dist > this.bucketM || !isWalkable(this.world, x1, z1)) {
        return { kind: 'discard' };
      }
      this.bucketM -= dist;
      this.accept(m);
      this.desyncSinceMs = undefined;
      return { kind: 'accept' };
    }

    const blocked = !this.pathWalkable(x0, z0, x1, z1, dist);
    if (blocked || dist > this.bucketM) {
      this.desyncSinceMs = nowMs;
      return {
        kind: 'correct',
        x: this.pos.x,
        z: this.pos.z,
        heading: this.pos.heading,
        reason: blocked ? 'blocked' : 'overdraft',
      };
    }
    this.bucketM -= dist;
    this.accept(m);
    return { kind: 'accept' };
  }

  private accept(m: MoveInput): void {
    this.pos = { x: m.x, z: m.z, heading: m.heading };
  }

  // Samples every 1 m along the segment (excluding the start, which is already authoritative),
  // then the end point, which is always checked.
  private pathWalkable(x0: number, z0: number, x1: number, z1: number, dist: number): boolean {
    for (let s = PATH_SAMPLE_M; s < dist; s += PATH_SAMPLE_M) {
      const t = s / dist;
      const x = x0 + (x1 - x0) * t;
      const z = z0 + (z1 - z0) * t;
      if (!insideWorld(x, z) || !isWalkable(this.world, x, z)) return false;
    }
    return insideWorld(x1, z1) && isWalkable(this.world, x1, z1);
  }
}
