import { describe, expect, it } from 'vitest';
import type { DecodedChannel, DecodedPack } from './decodedPack';
import { PoseEvaluationError, evaluatePose, sampleChannel } from './poseEvaluator';

const caught = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

const rotationChannel = (a: number[], b: number[]): DecodedChannel => ({
  node: 0,
  path: 'rotation',
  interpolation: 'LINEAR',
  times: Float32Array.from([0, 1]),
  values: Float32Array.from([...a, ...b]),
  stride: 4,
});

/** The textbook formula, written out: sin((1-f)a)/sin(a) * q0 + sin(fa)/sin(a) * q1 with cos(a) = q0.q1. */
function slerpByFormula(q0: number[], q1: number[], f: number): number[] {
  const angle = Math.acos(q0.reduce((sum, v, i) => sum + v * q1[i], 0));
  const w0 = Math.sin((1 - f) * angle) / Math.sin(angle);
  const w1 = Math.sin(f * angle) / Math.sin(angle);
  return q0.map((v, i) => w0 * v + w1 * q1[i]);
}

const aboutX = (degrees: number) => [
  Math.sin((degrees * Math.PI) / 360),
  0,
  0,
  Math.cos((degrees * Math.PI) / 360),
];

/** Two quaternions are the same rotation when they match up to sign. */
const sameRotation = (a: number[], b: number[]) =>
  Math.abs(a.reduce((sum, v, i) => sum + v * b[i], 0));

describe('rotation sampling', () => {
  // P34: at 160 degrees between keys a normalised lerp is 5.6 degrees off a slerp at t = 0.25.
  it('slerps a large angle, not a normalised lerp', () => {
    const q0 = aboutX(0);
    const q1 = aboutX(160);
    const got = sampleChannel(rotationChannel(q0, q1), 0.25);
    const want = slerpByFormula(q0, q1, 0.25);
    got.forEach((v, i) => expect(v).toBeCloseTo(want[i], 6));
    expect(got).toEqual(
      expect.arrayContaining([expect.closeTo(Math.sin((40 * Math.PI) / 360), 6)]),
    );
  });

  // P30: -q is the same rotation as q, so the short way round must be taken.
  it('takes the shortest path when the second key has the opposite sign', () => {
    const q0 = aboutX(0);
    const q1 = aboutX(40).map((v) => -v);
    const halfway = sampleChannel(rotationChannel(q0, q1), 0.5);
    expect(sameRotation(halfway, aboutX(20))).toBeCloseTo(1, 6);
    const quarter = sampleChannel(rotationChannel(q0, q1), 0.25);
    expect(sameRotation(quarter, aboutX(10))).toBeCloseTo(1, 6);
  });
});

const cyclicPack = (parents: number[]): DecodedPack => ({
  nodes: parents.map((parent, i) => ({
    name: `n${i}`,
    parent,
    translation: [0, 0, 0],
    rotation: [0, 0, 0, 1],
    scale: [1, 1, 1],
  })),
  skins: [],
  meshes: [],
  animations: [],
});

describe('a broken pack', () => {
  // P42
  it('reports a cyclic node hierarchy as a typed error, not a hang or a stack overflow', () => {
    for (const parents of [[1, 0], [0], [1, 2, 0]]) {
      const run = () => evaluatePose(cyclicPack(parents), null, 0);
      expect(caught(run)).toBeInstanceOf(PoseEvaluationError);
      expect(run).toThrow('the node hierarchy has a cycle');
    }
  });

  it('names a clip the pack does not have', () => {
    expect(caught(() => evaluatePose(cyclicPack([-1]), 'walk', 0))).toBeInstanceOf(
      PoseEvaluationError,
    );
  });
});
