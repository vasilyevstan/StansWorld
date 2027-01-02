import type { DecodedPack } from '../decodedPack';
import { evaluatePose } from '../poseEvaluator';
import { lod1LidVertices } from './poseGuard';
import { percentile } from './poseMeasure';

/** Gate 7 limits (ruling GA7), mm: the p95 and p99 of the band's surface error; the maximum is never gated. */
export const TRANSFER_LIMITS = {
  lod1: { p95: 7.6, p99: 20 },
  lod2: { p95: 6.6, p99: 20 },
} as const;

/** The poses the transfer is measured in: the lying pose and two phases of lie_down. */
export const TRANSFER_POSES: readonly (readonly [clip: string, seconds: number])[] = [
  ['sleep', 0],
  ['lie_down', 0.75],
  ['lie_down', 1.1],
];

const CELL = 0.005;
const KEY_SPAN = 4096;

export interface Coordinate {
  /** Triangle index in the surface index. */
  tri: number;
  u: number;
  v: number;
  /** Signed distance along the unit normal of the triangle, metres. */
  distance: number;
  /** Euclidean distance to the closest point of the surface, metres. */
  nearest: number;
}

/** The triangles of a set of primitives, with a uniform grid for nearest-point queries. */
export class SurfaceIndex {
  readonly count: number;
  readonly corners: Float64Array;
  readonly primitive: Uint32Array;
  readonly vertices: Uint32Array;
  private readonly cells = new Map<number, number[]>();
  private readonly size: number;
  private readonly span: number;

  constructor(positions: Float32Array[], indices: Uint32Array[], size = CELL) {
    this.size = size;
    const corners: number[] = [];
    const primitive: number[] = [];
    const vertices: number[] = [];
    positions.forEach((p, prim) => {
      const index = indices[prim];
      for (let t = 0; t + 2 < index.length; t += 3) {
        const [a, b, c] = [index[t], index[t + 1], index[t + 2]];
        const e1 = [0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]);
        const e2 = [0, 1, 2].map((k) => p[c * 3 + k] - p[a * 3 + k]);
        const area = Math.hypot(
          e1[1] * e2[2] - e1[2] * e2[1],
          e1[2] * e2[0] - e1[0] * e2[2],
          e1[0] * e2[1] - e1[1] * e2[0],
        );
        if (!(area > 1e-12)) continue;
        for (const v of [a, b, c]) corners.push(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]);
        primitive.push(prim);
        vertices.push(a, b, c);
      }
    });
    if (primitive.length === 0) throw new Error('the surface has no triangle with an area');
    this.count = primitive.length;
    this.corners = Float64Array.from(corners);
    this.primitive = Uint32Array.from(primitive);
    this.vertices = Uint32Array.from(vertices);
    let far = 0;
    for (let tri = 0; tri < this.count; tri++) {
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      for (let k = 0; k < 3; k++) {
        for (let axis = 0; axis < 3; axis++) {
          const value = this.corners[tri * 9 + k * 3 + axis];
          lo[axis] = Math.min(lo[axis], value);
          hi[axis] = Math.max(hi[axis], value);
        }
      }
      const [x0, y0, z0] = lo.map((v) => Math.floor(v / size));
      const [x1, y1, z1] = hi.map((v) => Math.floor(v / size));
      far = Math.max(
        far,
        Math.abs(x0),
        Math.abs(y0),
        Math.abs(z0),
        Math.abs(x1),
        Math.abs(y1),
        Math.abs(z1),
      );
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          for (let z = z0; z <= z1; z++) {
            const key = this.key(x, y, z);
            const list = this.cells.get(key);
            if (list) list.push(tri);
            else this.cells.set(key, [tri]);
          }
        }
      }
    }
    this.span = far;
  }

  private key(x: number, y: number, z: number): number {
    return ((x + KEY_SPAN / 2) * KEY_SPAN + (y + KEY_SPAN / 2)) * KEY_SPAN + (z + KEY_SPAN / 2);
  }

  /** The nearest triangle to (px, py, pz), and the closest point on it (Ericson). */
  nearest(px: number, py: number, pz: number): { tri: number; distance: number } {
    const [cx, cy, cz] = [px, py, pz].map((v) => Math.floor(v / this.size));
    let best = Number.POSITIVE_INFINITY;
    let bestTri = -1;
    const seen = new Set<number>();
    const reach = this.span + Math.max(Math.abs(cx), Math.abs(cy), Math.abs(cz)) + 2;
    for (let r = 0; r <= reach; r++) {
      for (let x = cx - r; x <= cx + r; x++) {
        for (let y = cy - r; y <= cy + r; y++) {
          const edge = x === cx - r || x === cx + r || y === cy - r || y === cy + r;
          const step = edge ? 1 : 2 * r || 1;
          for (let z = cz - r; z <= cz + r; z += step) {
            const list = this.cells.get(this.key(x, y, z));
            if (!list) continue;
            for (const tri of list) {
              if (seen.has(tri)) continue;
              seen.add(tri);
              const d = this.distanceTo(tri, px, py, pz);
              if (d < best) {
                best = d;
                bestTri = tri;
              }
            }
          }
        }
      }
      if (best <= r * this.size) break;
    }
    return { tri: bestTri, distance: best };
  }

  private distanceTo(tri: number, px: number, py: number, pz: number): number {
    const c = this.corners;
    const o = tri * 9;
    const ab = [c[o + 3] - c[o], c[o + 4] - c[o + 1], c[o + 5] - c[o + 2]];
    const ac = [c[o + 6] - c[o], c[o + 7] - c[o + 1], c[o + 8] - c[o + 2]];
    const ap = [px - c[o], py - c[o + 1], pz - c[o + 2]];
    const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const d1 = dot(ab, ap);
    const d2 = dot(ac, ap);
    let q: number[];
    const at = (s: number, t: number) => [0, 1, 2].map((k) => ab[k] * s + ac[k] * t);
    if (d1 <= 0 && d2 <= 0) q = [0, 0, 0];
    else {
      const bp = [ap[0] - ab[0], ap[1] - ab[1], ap[2] - ab[2]];
      const d3 = dot(ab, bp);
      const d4 = dot(ac, bp);
      const cp = [ap[0] - ac[0], ap[1] - ac[1], ap[2] - ac[2]];
      const d5 = dot(ab, cp);
      const d6 = dot(ac, cp);
      const vc = d1 * d4 - d3 * d2;
      const vb = d5 * d2 - d1 * d6;
      const va = d3 * d6 - d5 * d4;
      if (d3 >= 0 && d4 <= d3) q = ab;
      else if (vc <= 0 && d1 >= 0 && d3 <= 0) q = at(d1 / (d1 - d3), 0);
      else if (d6 >= 0 && d5 <= d6) q = ac;
      else if (vb <= 0 && d2 >= 0 && d6 <= 0) q = at(0, d2 / (d2 - d6));
      else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
        const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
        q = [0, 1, 2].map((k) => ab[k] + (ac[k] - ab[k]) * w);
      } else {
        const denom = 1 / (va + vb + vc);
        q = at(vb * denom, vc * denom);
      }
    }
    return Math.hypot(ap[0] - q[0], ap[1] - q[1], ap[2] - q[2]);
  }
}

const sub = (a: ArrayLike<number>, b: ArrayLike<number>) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: number[], b: number[]) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (a: number[]) => {
  const n = Math.hypot(a[0], a[1], a[2]);
  return n > 0 ? [a[0] / n, a[1] / n, a[2] / n] : [0, 0, 0];
};

/** Each point as (u, v, d) over its nearest triangle: unclamped affine coordinates and the signed distance along the normal. */
export function transferCoordinates(index: SurfaceIndex, points: Float32Array): Coordinate[] {
  const out: Coordinate[] = [];
  for (let i = 0; i < points.length; i += 3) {
    const { tri, distance: nearest } = index.nearest(points[i], points[i + 1], points[i + 2]);
    const c = index.corners;
    const o = tri * 9;
    const a = [c[o], c[o + 1], c[o + 2]];
    const e1 = sub([c[o + 3], c[o + 4], c[o + 5]], a);
    const e2 = sub([c[o + 6], c[o + 7], c[o + 8]], a);
    const w = sub([points[i], points[i + 1], points[i + 2]], a);
    const [g11, g12, g22] = [dot(e1, e1), dot(e1, e2), dot(e2, e2)];
    const det = g11 * g22 - g12 * g12;
    const [r1, r2] = [dot(w, e1), dot(w, e2)];
    out.push({
      tri,
      u: (g22 * r1 - g12 * r2) / det,
      v: (g11 * r2 - g12 * r1) / det,
      distance: dot(w, unit(cross(e1, e2))),
      nearest,
    });
  }
  return out;
}

/** Where each band vertex should be on the posed surface, against where it is: the distance in mm. */
export function transferErrors(
  index: SurfaceIndex,
  coordinates: readonly Coordinate[],
  posed: Float32Array[],
  band: Float32Array,
): Float64Array {
  const out = new Float64Array(coordinates.length);
  coordinates.forEach((co, i) => {
    const p = posed[index.primitive[co.tri]];
    const [a, b, c] = [0, 1, 2].map((k) => {
      const v = index.vertices[co.tri * 3 + k] * 3;
      return [p[v], p[v + 1], p[v + 2]];
    });
    const e1 = sub(b, a);
    const e2 = sub(c, a);
    const n = unit(cross(e1, e2));
    const r = [0, 1, 2].map((k) => a[k] + co.u * e1[k] + co.v * e2[k] + co.distance * n[k]);
    out[i] = Math.hypot(band[i * 3] - r[0], band[i * 3 + 1] - r[1], band[i * 3 + 2] - r[2]) * 1000;
  });
  return out;
}

export interface BandTransfer {
  p95: number;
  p99: number;
  vertices: number;
}

export interface TransferMeasure {
  /** Judged (L60 b): every lod1 vertex except the lid-weighted ones, which turn by design and hide inside the head. */
  lod1: BandTransfer;
  /** Printed beside it (L60 a): every lod1 vertex. */
  lod1All: BandTransfer;
  lod2: BandTransfer;
  /** Band meshes that have no lod0 mesh of the same base: a finding, never a skip. */
  missing: string[];
}

const baseOf = (name: string): string => name.replace(/_lod[0-2H]$/, '');

/** Bind-pose surface transfer of lod1 and lod2 onto lod0, each band on its own skin, in the given poses. */
export function measureTransfer(pack: DecodedPack, poses = TRANSFER_POSES): TransferMeasure {
  const bind = evaluatePose(pack, null, 0);
  const posed = poses.map(([clip, seconds]) => evaluatePose(pack, clip, seconds));
  const at = (name: string) => pack.meshes.findIndex((mesh) => mesh.name === name);
  const indexOf = new Map<string, SurfaceIndex | undefined>();
  const surface = (base: string): SurfaceIndex | undefined => {
    if (!indexOf.has(base)) {
      const m = at(`${base}_lod0`);
      indexOf.set(
        base,
        m < 0
          ? undefined
          : new SurfaceIndex(
              bind[m].positions,
              pack.meshes[m].primitives.map((p) => p.indices),
            ),
      );
    }
    return indexOf.get(base);
  };
  const missing: string[] = [];
  const lids = lod1LidVertices(pack);
  const summary = (errors: number[][]): BandTransfer => ({
    vertices: errors[0]?.length ?? 0,
    p95: Math.max(...errors.map((e) => percentile(e, 0.95))),
    p99: Math.max(...errors.map((e) => percentile(e, 0.99))),
  });
  const bands = {} as Record<'lod1' | 'lod2', { kept: BandTransfer; all: BandTransfer }>;
  for (const band of ['lod1', 'lod2'] as const) {
    const all: number[][] = poses.map(() => []);
    const kept: number[][] = poses.map(() => []);
    for (let m = 0; m < pack.meshes.length; m++) {
      const name = pack.meshes[m].name;
      if (!name.endsWith(`_${band}`)) continue;
      const index = surface(baseOf(name));
      if (!index) {
        missing.push(name);
        continue;
      }
      bind[m].positions.forEach((points, prim) => {
        const coordinates = transferCoordinates(index, points);
        const lid = band === 'lod1' ? lids.get(name)?.[prim] : undefined;
        posed.forEach((pose, k) => {
          const twin = pose[at(`${baseOf(name)}_lod0`)].positions;
          const errors = transferErrors(index, coordinates, twin, pose[m].positions[prim]);
          errors.forEach((error, v) => {
            all[k].push(error);
            if (!lid?.has(v)) kept[k].push(error);
          });
        });
      });
    }
    bands[band] = { kept: summary(kept), all: summary(all) };
  }
  return { lod1: bands.lod1.kept, lod1All: bands.lod1.all, lod2: bands.lod2.kept, missing };
}

export function judgeTransfer(
  measure: Pick<TransferMeasure, 'lod1' | 'lod2'>,
  missing: readonly string[],
): string[] {
  const out = missing.map(
    (name) => `gate 7: ${name} has no lod0 mesh of the same base to transfer from`,
  );
  for (const band of ['lod1', 'lod2'] as const) {
    const m = measure[band];
    if (m.vertices === 0) {
      out.push(`gate 7: ${band} has no vertices to measure`);
      continue;
    }
    const limit = TRANSFER_LIMITS[band];
    if (!(m.p95 <= limit.p95))
      out.push(
        `gate 7: ${band} p95 surface error is ${m.p95.toFixed(2)} mm, at most ${limit.p95} mm`,
      );
    if (!(m.p99 <= limit.p99))
      out.push(
        `gate 7: ${band} p99 surface error is ${m.p99.toFixed(2)} mm, at most ${limit.p99} mm`,
      );
  }
  return out;
}

export function checkSurfaceTransfer(pack: DecodedPack): string[] {
  const measure = measureTransfer(pack);
  return judgeTransfer(measure, measure.missing);
}
