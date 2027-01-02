import type { BandSpec } from '@stansworld/characters';
import type { DecodedPack } from '../decodedPack';
import type { Mat4 } from '../poseEvaluator';

// The pose the runtime band is judged in: the head joint's bind-to-posed matrix at frame 0 of the
// `sleep` clip, as numbers (glTF column-major, the pack's axes), read from the pack built at
// d32d791 by `assets:build cosmonaut`. `assets:verify` derives it again from the real pack.
export const BAND_POSE = {
  clip: 'sleep',
  seconds: 0,
  joint: 'j05_head',
  bindToPosed: [] as readonly number[],
};

// Vertices of a lip or a flat of the rim are within 1.5 mm of the strip less its 1 mm standoff.
export const RIM_AGREEMENT_M = 0.0015;
export const CLEARANCE_MIN_DEG = 5;
export const FACING_MAX_DEG = 10;
export const POSE_TOLERANCE_M = 0.001;
export const POSE_TOLERANCE_DEG = 0.5;
// The camera of the gate, in the pack's axes: behind the sleeper, 0.35 rad above the horizon.
export const GATE_PITCH_RAD = 0.35;

export interface RimReading {
  mesh: string;
  lod: string;
  maxRadiusM: number;
  gapM: number;
}

export function readRim(_pack: DecodedPack, _spec: BandSpec): RimReading[] {
  throw new Error('not implemented');
}

export function judgeRim(_readings: readonly RimReading[], _spec: BandSpec): string[] {
  throw new Error('not implemented');
}

// The smallest angle between a copy's ends and any hardware vertex within the strip's height.
export function hardwareClearanceDeg(_pack: DecodedPack, _spec: BandSpec, _copy: number): number {
  throw new Error('not implemented');
}

export function judgeClearance(_gapDeg: number): string[] {
  throw new Error('not implemented');
}

export function headSkinMatrix(_pack: DecodedPack, _clip: string, _seconds: number): Mat4 {
  throw new Error('not implemented');
}

export function judgePoseFixture(_committed: readonly number[], _derived: ArrayLike<number>): string[] {
  throw new Error('not implemented');
}

// The angle between the copy's outward normal, posed by `skin`, and the direction to the camera.
export function copyFacingDeg(
  _skin: ArrayLike<number>,
  _spec: BandSpec,
  _copy: number,
  _toCamera: readonly [number, number, number],
): number {
  throw new Error('not implemented');
}

export function judgeFacing(_anglesDeg: readonly number[]): string[] {
  throw new Error('not implemented');
}

// The share of the copy's ink a camera behind the sleeper sees, after the opaque geometry of the pose.
export function visibleFraction(
  _pack: DecodedPack,
  _spec: BandSpec,
  _copy: number,
  _clip: string,
  _seconds: number,
): number {
  throw new Error('not implemented');
}

export function judgeVisible(_fraction: number, _what: string): string[] {
  throw new Error('not implemented');
}

// The band gates of a decoded pack (G6, the parts that need no browser); empty when the pack has no band.
export function checkBandGates(_pack: DecodedPack | undefined): string[] {
  throw new Error('not implemented');
}
