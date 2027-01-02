import { describe, expect, it } from 'vitest';
import type { DecodedChannel, DecodedPack } from '../decodedPack';
import {
  type FidelityMeasure,
  FIDELITY_LIMITS,
  judgeFidelity,
  measureFidelity,
} from './poseFidelity';

const node = (name: string) => ({
  name,
  parent: -1,
  translation: [0, 0, 0] as [number, number, number],
  rotation: [0, 0, 0, 1] as [number, number, number, number],
  scale: [1, 1, 1] as [number, number, number],
});

const aboutX = (degrees: number): number[] => {
  const half = (degrees * Math.PI) / 360;
  return [Math.sin(half), 0, 0, Math.cos(half)];
};

const rotation = (times: number[], degrees: number[], nodeIndex = 1): DecodedChannel => ({
  node: nodeIndex,
  path: 'rotation',
  interpolation: 'LINEAR',
  times: Float32Array.from(times),
  values: Float32Array.from(degrees.flatMap(aboutX)),
  stride: 4,
});

const translation = (times: number[], metres: number[]): DecodedChannel => ({
  node: 1,
  path: 'translation',
  interpolation: 'LINEAR',
  times: Float32Array.from(times),
  values: Float32Array.from(metres.flatMap((y) => [0, y, 0])),
  stride: 3,
});

const pack = (
  clips: Record<string, DecodedChannel[]>,
  names = ['j00_root', 'j01_pelvis'],
): DecodedPack => ({
  nodes: names.map(node),
  skins: [],
  meshes: [],
  animations: Object.entries(clips).map(([name, channels]) => ({ name, channels })),
});

describe('pose fidelity across the pipeline', () => {
  const times = [0, 0.5, 1];

  it('is zero for the same clips, and a flipped quaternion is the same rotation', () => {
    const a = pack({ sleep: [rotation(times, [0, 40, 80]), translation(times, [0, 0.1, 0.2])] });
    const b = pack({ sleep: [rotation(times, [0, 40, 80]), translation(times, [0, 0.1, 0.2])] });
    b.animations[0].channels[0].values = b.animations[0].channels[0].values.map((v) => -v);
    const m = measureFidelity(a, b);
    expect(m.rotationDeg).toBeCloseTo(0, 4);
    expect(m.translationMm).toBeCloseTo(0, 6);
    expect(m.missing).toEqual([]);
  });

  it('reports a rotation one degree off as 1.000 degrees, and a translation 1 mm off as 1.000 mm', () => {
    const a = pack({ sleep: [rotation(times, [0, 40, 80]), translation(times, [0, 0.1, 0.2])] });
    const b = pack({ sleep: [rotation(times, [0, 41, 80]), translation(times, [0, 0.101, 0.2])] });
    const m = measureFidelity(a, b);
    expect(m.rotationDeg).toBeCloseTo(1, 3);
    expect(m.translationMm).toBeCloseTo(1, 3);
    expect(m.worst.rotation).toMatchObject({ clip: 'sleep', joint: 'j01_pelvis', seconds: 0.5 });
  });

  it('samples the optimised clip at every key time of the intermediate, not at its own keys', () => {
    const a = pack({ sleep: [rotation([0, 0.25, 0.5, 0.75, 1], [0, 10, 20, 30, 90])] });
    const b = pack({ sleep: [rotation([0, 1], [0, 90])] });
    expect(measureFidelity(a, b).rotationDeg).toBeCloseTo(37.5, 3);
  });

  it('counts a clip, a track or a joint that the optimised pack lost as missing', () => {
    const a = pack({
      sleep: [rotation(times, [0, 1, 2]), translation(times, [0, 0, 0])],
      idle: [rotation(times, [0, 1, 2])],
    });
    const lostClip = pack({ sleep: [rotation(times, [0, 1, 2]), translation(times, [0, 0, 0])] });
    const lostTrack = pack({
      sleep: [rotation(times, [0, 1, 2])],
      idle: [rotation(times, [0, 1, 2])],
    });
    const lostJoint = pack(
      {
        sleep: [rotation(times, [0, 1, 2], 0), translation(times, [0, 0, 0])],
        idle: [rotation(times, [0, 1, 2], 0)],
      },
      ['j00_root', 'j99_other'],
    );
    expect(measureFidelity(a, lostClip).missing.join('\n')).toContain('clip idle');
    expect(measureFidelity(a, lostTrack).missing.join('\n')).toContain(
      'sleep j01_pelvis translation',
    );
    expect(measureFidelity(a, lostJoint).missing.join('\n')).toContain('sleep j01_pelvis rotation');
  });

  it('is undefined-safe for a pack with no clips: nothing to compare is reported, not passed', () => {
    expect(measureFidelity(pack({}), pack({})).clips).toBe(0);
  });
});

describe('the fidelity judge', () => {
  const measure = (over: Partial<FidelityMeasure> = {}): FidelityMeasure => ({
    rotationDeg: 0.0047,
    translationMm: 0.12,
    worst: { rotation: null, translation: null },
    missing: [],
    clips: 4,
    keys: 100,
    ...over,
  });

  it('passes the shipped measure', () => {
    expect(judgeFidelity(measure())).toEqual([]);
  });

  it('holds each limit at its boundary: the limit passes, the next printed value fails', () => {
    expect(FIDELITY_LIMITS).toEqual({ rotationDeg: 0.032, translationMm: 0.18 });
    expect(judgeFidelity(measure({ rotationDeg: 0.032 }))).toEqual([]);
    expect(judgeFidelity(measure({ rotationDeg: 0.033 })).join('\n')).toContain('rotation');
    expect(judgeFidelity(measure({ translationMm: 0.18 }))).toEqual([]);
    expect(judgeFidelity(measure({ translationMm: 0.19 })).join('\n')).toContain('translation');
  });

  it('fails closed on nothing compared, a missing track, and a NaN', () => {
    expect(judgeFidelity(measure({ clips: 0 })).join('\n')).toContain('no clips');
    expect(judgeFidelity(measure({ missing: ['clip idle'] })).join('\n')).toContain('clip idle');
    expect(judgeFidelity(measure({ rotationDeg: Number.NaN })).join('\n')).toContain('rotation');
    expect(judgeFidelity(measure({ translationMm: Number.NaN })).join('\n')).toContain(
      'translation',
    );
  });

  it('separates the shipped measure from a 10 bit requantisation of the rotations (0.2227 deg, 0.283 mm)', () => {
    expect(judgeFidelity(measure({ rotationDeg: 0.2227, translationMm: 0.283 })).length).toBe(2);
  });
});
