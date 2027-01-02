import { describe, expect, it } from 'vitest';
import type { DecodedPack } from '../decodedPack';
import {
  PoseSampler,
  breathCount,
  clipFrames,
  dominantOn,
  keyFrames,
  percentile,
} from './poseMeasure';

/** Two joints; one lod0 mesh of two vertices: the first on j00, the second carrying no weight at all; j00 slides 0.5 m in z over a second. */
const tinyPack = (): DecodedPack => ({
  nodes: [
    {
      name: 'j00_root',
      parent: -1,
      translation: [0, 0, 0],
      rotation: [0, 0, 0, 1],
      scale: [1, 1, 1],
    },
    {
      name: 'j01_child',
      parent: 0,
      translation: [0, 1, 0],
      rotation: [0, 0, 0, 1],
      scale: [1, 1, 1],
    },
    { name: 'mesh', parent: -1, translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
  ],
  skins: [
    {
      joints: [0, 1],
      inverseBind: Float64Array.from([
        1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1,
        0, 1,
      ]),
    },
  ],
  meshes: [
    {
      node: 2,
      name: 'body_lod0',
      skin: 0,
      primitives: [
        {
          positions: Float32Array.from([0, 0, 0, 0, 1, 0]),
          joints: Uint16Array.from([0, 0, 0, 0, 1, 0, 0, 0]),
          weights: Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]),
          indices: Uint32Array.from([0, 1, 0]),
          material: 'm',
          alphaMode: 'OPAQUE',
          alphaCutoff: 0.5,
        },
      ],
    },
  ],
  animations: [
    {
      name: 'slide',
      channels: [
        {
          node: 0,
          path: 'translation',
          interpolation: 'LINEAR',
          times: Float32Array.from([0, 1]),
          values: Float32Array.from([0, 0, 0, 0, 0, 0.5]),
          stride: 3,
        },
      ],
    },
  ],
});

describe('the pose sampler on a hand-built pack', () => {
  it('measures a move in z as well as in x and y', () => {
    const sampler = new PoseSampler(tinyPack());
    expect(sampler.maxDistance(['slide', 0], ['slide', 30], false)).toBeCloseTo(500, 3);
  });

  it('counts a vertex with no weight as dominated by no joint', () => {
    expect(dominantOn(tinyPack(), ['j01_child'])).toEqual([]);
    expect(dominantOn(tinyPack(), ['j00_root'])).toEqual([{ primitive: 0, vertex: 0 }]);
  });

  it('takes the frame count of a clip from its last key, rounding a float32 time just under it up', () => {
    const pack = tinyPack();
    pack.animations[0].channels[0].times = Float32Array.from([0, 0.99999994]);
    expect(clipFrames(pack, 'slide')).toBe(30);
  });
});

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

  it('sets the prominence between 40 % (a ripple) and 60 % (a breath) of the range', () => {
    expect(breathCount([0, 10, 0, 4, 0, 0])).toBe(1);
    expect(breathCount([0, 10, 0, 6, 0, 0])).toBe(2);
  });

  it('finds a maximum at the first sample of a loop', () => {
    expect(breathCount([10, 5, 0, 5])).toBe(1);
  });
});
