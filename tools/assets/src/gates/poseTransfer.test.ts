import { describe, expect, it } from 'vitest';
import type { DecodedPack } from '../decodedPack';
import {
  SurfaceIndex,
  measureTransfer,
  TRANSFER_LIMITS,
  judgeTransfer,
  transferCoordinates,
  transferErrors,
} from './poseTransfer';

const soup = (triangles: number[][][]) => {
  const positions = Float32Array.from(triangles.flat(2));
  const indices = Uint32Array.from(triangles.flatMap((_, t) => [t * 3, t * 3 + 1, t * 3 + 2]));
  return { positions, indices };
};
const points = (...p: number[][]) => Float32Array.from(p.flat());

/** Two triangles of the plane z = 0 over the unit square, in metres. */
const square = () =>
  soup([
    [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
    ],
    [
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
    ],
  ]);

const bruteNearest = (s: ReturnType<typeof square>, p: number[]): number => {
  let best = Number.POSITIVE_INFINITY;
  for (let t = 0; t < s.indices.length; t += 3) {
    const index = new SurfaceIndex(
      [s.positions],
      [new Uint32Array(s.indices.subarray(t, t + 3))],
      1,
    );
    const c = transferCoordinates(index, points(p))[0];
    best = Math.min(best, c.nearest);
  }
  return best;
};

describe('gate 7: the bind-pose surface transfer', () => {
  it('writes a point over the surface as (u, v, d) and gives it back on the same triangle', () => {
    const s = square();
    const index = new SurfaceIndex([s.positions], [s.indices]);
    const [c] = transferCoordinates(index, points([0.25, 0.5, 0.004]));
    expect(c.u).toBeCloseTo(0.25, 6);
    expect(c.v).toBeCloseTo(0.5, 6);
    expect(c.distance).toBeCloseTo(0.004, 6);
    expect(transferErrors(index, [c], [s.positions], points([0.25, 0.5, 0.004]))[0]).toBeLessThan(
      1e-7,
    );
  });

  it('keeps the sign of the side of the surface a point is on', () => {
    const s = square();
    const index = new SurfaceIndex([s.positions], [s.indices]);
    const [above, below] = transferCoordinates(index, points([0.2, 0.2, 0.01], [0.2, 0.2, -0.01]));
    expect(above.distance).toBeCloseTo(0.01, 6);
    expect(below.distance).toBeCloseTo(-0.01, 6);
  });

  it('does not clamp u and v: a point off the edge is carried as an extrapolation of its nearest triangle', () => {
    const s = square();
    const index = new SurfaceIndex([s.positions], [s.indices]);
    const p = points([-0.1, 0.3, 0.002]);
    const [c] = transferCoordinates(index, p);
    expect(c.u).toBeCloseTo(-0.1, 6);
    expect(c.v).toBeCloseTo(0.3, 6);
    expect(transferErrors(index, [c], [s.positions], p)[0]).toBeLessThan(1e-7);
  });

  it('carries the point with a posed triangle and reports the distance to the posed band vertex in mm', () => {
    const s = square();
    const index = new SurfaceIndex([s.positions], [s.indices]);
    const p = points([0.25, 0.5, 0.004]);
    const [c] = transferCoordinates(index, p);
    const moved = Float32Array.from(s.positions, (v, i) => (i % 3 === 0 ? v + 0.1 : v));
    // the surface moved 100 mm in x; a band vertex that stayed put is 100 mm off, one that moved with it is not
    expect(transferErrors(index, [c], [moved], p)[0]).toBeCloseTo(100, 3);
    expect(transferErrors(index, [c], [moved], points([0.35, 0.5, 0.004]))[0]).toBeLessThan(1e-4);
    // a vertex 3 mm above where it should be
    expect(transferErrors(index, [c], [moved], points([0.35, 0.5, 0.007]))[0]).toBeCloseTo(3, 3);
  });

  it('follows a turn of the triangle, the normal included', () => {
    const s = square();
    const index = new SurfaceIndex([s.positions], [s.indices]);
    const [c] = transferCoordinates(index, points([0.25, 0.5, 0.01]));
    // turn the whole surface a quarter about the y axis: (x, y, z) -> (z, y, -x)
    const turned = Float32Array.from(s.positions, (_, i) => {
      const k = i - (i % 3);
      const p = s.positions;
      return [p[k + 2], p[k + 1], -p[k]][i % 3];
    });
    expect(transferErrors(index, [c], [turned], points([0.01, 0.5, -0.25]))[0]).toBeLessThan(1e-4);
  });

  it('takes the nearest triangle over every primitive, edges and corners included, like a brute search', () => {
    const triangles: number[][][] = [];
    let seed = 7;
    const rnd = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    for (let t = 0; t < 120; t++) {
      const at = [rnd() * 0.4, rnd() * 0.4, rnd() * 0.4];
      triangles.push([0, 1, 2].map(() => at.map((v) => v + (rnd() - 0.5) * 0.05)));
    }
    const s = soup(triangles);
    const index = new SurfaceIndex([s.positions], [s.indices], 0.01);
    for (let k = 0; k < 60; k++) {
      const p = [rnd() * 0.5 - 0.05, rnd() * 0.5 - 0.05, rnd() * 0.5 - 0.05];
      const [c] = transferCoordinates(index, points(p));
      const whole = { positions: s.positions, indices: s.indices };
      expect(c.nearest).toBeCloseTo(bruteNearest(whole as ReturnType<typeof square>, p), 6);
    }
  });

  it('skips degenerate triangles and refuses a surface with none left', () => {
    const flat = soup([
      [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
      ],
    ]);
    expect(() => new SurfaceIndex([flat.positions], [flat.indices])).toThrow(/no triangle/);
  });

  describe('measureTransfer pools per pose and takes the worst pose', () => {
    /** lod0: one triangle on j00, which slides 0.5 m in z at t = 1; lod1: 100 vertices on the triangle, `still` of them on the static j02. */
    const pack = (still: number, stillName = 'j02_still', zeroWeightSlot = false): DecodedPack => {
      const rest = { rotation: [0, 0, 0, 1], scale: [1, 1, 1] } as const;
      const positions: number[] = [];
      const joints: number[] = [];
      const weights: number[] = [];
      for (let i = 0; i < 100; i++) {
        positions.push(0.2 + (i % 10) * 0.01, 0.2 + Math.floor(i / 10) * 0.01, 0);
        const named = i >= 100 - still ? 1 : 0;
        // A zero-weight slot that merely lists the joint: the vertex still rides j00.
        joints.push(zeroWeightSlot ? 0 : named, zeroWeightSlot ? named : 0, 0, 0);
        weights.push(1, 0, 0, 0);
      }
      const primitive = (p: number[], j: number[], w: number[], idx: number[]) => ({
        positions: Float32Array.from(p),
        joints: Uint16Array.from(j),
        weights: Float32Array.from(w),
        indices: Uint32Array.from(idx),
        material: 'm',
        alphaMode: 'OPAQUE' as const,
        alphaCutoff: 0.5,
      });
      const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      return {
        nodes: [
          { name: 'j00_root', parent: -1, translation: [0, 0, 0], ...rest },
          { name: stillName, parent: -1, translation: [0, 0, 0], ...rest },
          { name: 'body', parent: -1, translation: [0, 0, 0], ...rest },
        ],
        skins: [{ joints: [0, 1], inverseBind: Float64Array.from([...identity, ...identity]) }],
        meshes: [
          {
            node: 2,
            name: 'body_lod0',
            skin: 0,
            primitives: [
              primitive(
                [0, 0, 0, 1, 0, 0, 0, 1, 0],
                [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
                [0, 1, 2],
              ),
            ],
          },
          {
            node: 2,
            name: 'body_lod1',
            skin: 0,
            primitives: [primitive(positions, joints, weights, [0, 1, 2])],
          },
          {
            node: 2,
            name: 'body_lod2',
            skin: 0,
            primitives: [primitive(positions, joints, weights, [0, 1, 2])],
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
      } as DecodedPack;
    };
    const poses = [
      ['slide', 0],
      ['slide', 1],
    ] as const;
    it('takes the p99 at 0.99 and the worst pose, not the best', () => {
      const a = measureTransfer(pack(4), poses);
      expect(a.lod1.vertices).toBe(100);
      expect(a.lod1.p95).toBeLessThan(1);
      expect(a.lod1.p99).toBeGreaterThan(400);
      const b = measureTransfer(pack(10), poses);
      expect(b.lod1.p95).toBeGreaterThan(400);
    });
    it('judges lod1 without its lid-weighted vertices (L60 b) and keeps the all-vertices measure (a) beside it', () => {
      const m = measureTransfer(pack(10, 'j22_lid_up_l'), poses);
      expect(m.lod1.vertices).toBe(90);
      expect(m.lod1.p95).toBeLessThan(1);
      expect(m.lod1.p99).toBeLessThan(1);
      expect(m.lod1All.vertices).toBe(100);
      expect(m.lod1All.p95).toBeGreaterThan(400);
      expect(m.lod2.vertices).toBe(100);
      expect(m.lod2.p95).toBeGreaterThan(400);
    });
    it('does not exclude a vertex whose lid joint sits in a zero-weight slot (GA12)', () => {
      const m = measureTransfer(pack(10, 'j22_lid_up_l', true), poses);
      expect(m.lod1.vertices).toBe(100);
      expect(measureTransfer(pack(10, 'j22_lid_up_l'), poses).lod1.vertices).toBe(90);
    });
    it('does not exclude a vertex that merely rides a non-lid joint', () => {
      const m = measureTransfer(pack(10, 'j05_head'), poses);
      expect(m.lod1.vertices).toBe(100);
      expect(m.lod1.p95).toBeGreaterThan(400);
    });
  });

  describe('the limits (GA7): lod1 p95 7.6 mm, lod2 p95 6.6 mm, p99 20 mm for both', () => {
    const measure = (p95: number, p99: number) => ({ p95, p99, vertices: 100 });
    it('pins each limit at its boundary', () => {
      expect(TRANSFER_LIMITS).toEqual({ lod1: { p95: 7.6, p99: 20 }, lod2: { p95: 6.6, p99: 20 } });
      expect(judgeTransfer({ lod1: measure(7.6, 20), lod2: measure(6.6, 20) }, [])).toEqual([]);
      expect(judgeTransfer({ lod1: measure(7.61, 1), lod2: measure(1, 1) }, [])[0]).toContain(
        'lod1 p95',
      );
      expect(judgeTransfer({ lod1: measure(1, 20.01), lod2: measure(1, 1) }, [])[0]).toContain(
        'lod1 p99',
      );
      expect(judgeTransfer({ lod1: measure(1, 1), lod2: measure(6.61, 1) }, [])[0]).toContain(
        'lod2 p95',
      );
      expect(judgeTransfer({ lod1: measure(1, 1), lod2: measure(1, 20.01) }, [])[0]).toContain(
        'lod2 p99',
      );
      expect(judgeTransfer({ lod1: measure(Number.NaN, 1), lod2: measure(1, 1) }, [])).toHaveLength(
        1,
      );
    });
    it('judges a NaN p99 on its own', () => {
      expect(judgeTransfer({ lod1: measure(1, Number.NaN), lod2: measure(1, 1) }, [])).toHaveLength(
        1,
      );
    });
    it('reports a band mesh without a lod0 twin and a band with no vertices', () => {
      expect(
        judgeTransfer({ lod1: measure(1, 1), lod2: measure(1, 1) }, ['hat_lod1'])[0],
      ).toContain('hat_lod1');
      expect(
        judgeTransfer({ lod1: { p95: 0, p99: 0, vertices: 0 }, lod2: measure(1, 1) }, [])[0],
      ).toContain('no vertices');
    });
  });
});
