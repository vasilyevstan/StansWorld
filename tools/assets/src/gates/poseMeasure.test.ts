import { describe, expect, it } from 'vitest';
import type { DecodedPack } from '../decodedPack';
import { breathCount, keyFrames, percentile } from './poseMeasure';

describe('percentile', () => {
  it('takes sorted[floor(n * q)] when n * q is not an integer (21 values at 0.95 is index 19)', () => {
    const values = Array.from({ length: 21 }, (_, i) => i);
    expect(percentile(values, 0.95)).toBe(19);
    expect(percentile([...values].reverse(), 0.95)).toBe(19);
  });

  it('clamps to the last value and is NaN for nothing', () => {
    expect(percentile([1, 2, 3], 1)).toBe(3);
    expect(percentile([], 0.5)).toBeNaN();
  });
});

describe('keyFrames', () => {
  const pack = (times: number[]): DecodedPack => ({
    nodes: [],
    skins: [],
    meshes: [],
    animations: [
      {
        name: 'x',
        channels: [
          {
            node: 0,
            path: 'translation',
            interpolation: 'LINEAR',
            times: Float32Array.from(times),
            values: new Float32Array(times.length * 3),
            stride: 3,
          },
        ],
      },
    ],
  });

  it('rounds a float32 time just under a frame to that frame', () => {
    expect(keyFrames(pack([0, 0.06666666]), 'x')).toEqual([0, 2]);
    expect(keyFrames(pack([0.10000001]), 'x')).toEqual([3]);
  });

  it('joins the frames of every track and sorts them', () => {
    expect(keyFrames(pack([0.1, 0]), 'x')).toEqual([0, 3]);
    expect(keyFrames(pack([0]), 'missing')).toEqual([]);
  });
});

describe('breathCount', () => {
  it('counts a single big bump once', () => {
    expect(breathCount([0, 2, 4, 6, 8, 10, 8, 6, 4, 2])).toBe(1);
  });

  it('does not count a ripple under half the range as a breath', () => {
    // The ripple at 8 stands 1 above its valley: a tenth of the range, far under a half.
    expect(breathCount([0, 2, 4, 6, 8, 10, 7, 8, 5, 3, 1])).toBe(1);
  });

  it('counts two equal bumps twice and a flat series never', () => {
    expect(breathCount([0, 5, 10, 5, 0, 5, 10, 5])).toBe(2);
    expect(breathCount([3, 3, 3, 3])).toBe(0);
  });
});
