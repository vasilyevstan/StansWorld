import type { DecodedPack } from '../decodedPack';
import { evaluatePose, multiply, worldMatrices, type Mat4 } from '../poseEvaluator';
import { FPS } from './poseMeasure';

/*
 * Gate 6 instrument: how much of each eye a viewer sees, as a z-buffer of the posed decoded meshes.
 * It carries NO limit yet; the lead sets them from the printed table.
 */

type Vec = [number, number, number];

export const TAG_NONE = 0;
export const TAG_EYE_L = 1;
export const TAG_EYE_R = 2;
export const TAG_OTHER = 3;

export interface Tri {
  a: Vec;
  b: Vec;
  c: Vec;
  tag: number;
}

/** The one copy of the occlusion rule: only OPAQUE faces hide an eye; cutout and glass never do. */
export const occludes = (alphaMode: 'OPAQUE' | 'MASK' | 'BLEND'): boolean => alphaMode === 'OPAQUE';

export const PIXEL_MM = 0.2;
export const WINDOW_HALF_MM = 30;
export const DILATE_MM = 3;
/** Below this many pixels an open eye is too small to judge: the view is skipped and counted. */
export const PIXEL_FLOOR = 5000;

export interface Basis {
  right: Vec;
  up: Vec;
  /** Unit vector from the eye towards the camera. */
  dir: Vec;
}

const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: Vec): Vec => {
  const n = Math.hypot(...a) || 1;
  return [a[0] / n, a[1] / n, a[2] / n];
};

/** A camera on the head's forward axis turned by yaw about the head's up axis and pitch up (negative: down). */
export function viewBasis(headUp: Vec, headForward: Vec, yawDeg: number, pitchDeg: number): Basis {
  const up = unit(headUp);
  const forward = unit(headForward);
  const side = cross(up, forward);
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const horizontal: Vec = [
    forward[0] * Math.cos(yaw) + side[0] * Math.sin(yaw),
    forward[1] * Math.cos(yaw) + side[1] * Math.sin(yaw),
    forward[2] * Math.cos(yaw) + side[2] * Math.sin(yaw),
  ];
  const dir = unit([
    horizontal[0] * Math.cos(pitch) + up[0] * Math.sin(pitch),
    horizontal[1] * Math.cos(pitch) + up[1] * Math.sin(pitch),
    horizontal[2] * Math.cos(pitch) + up[2] * Math.sin(pitch),
  ]);
  const right = unit(cross(up, dir));
  return { right, up: cross(dir, right), dir };
}

export interface Camera extends Basis {
  centre: Vec;
}

export interface Raster {
  size: number;
  tag: Uint8Array;
}

/** Orthographic z-buffer of `tris` in a square window of 2 x halfMm around the camera centre; back faces are culled. */
export function rasterise(
  tris: readonly Tri[],
  camera: Camera,
  halfMm: number,
  pixelMm: number,
): Raster {
  const size = Math.round((2 * halfMm) / pixelMm);
  const tag = new Uint8Array(size * size);
  const depth = new Float32Array(size * size).fill(Number.NEGATIVE_INFINITY);
  const scale = 1000 / pixelMm;
  const project = (p: Vec): Vec => {
    const d: Vec = [p[0] - camera.centre[0], p[1] - camera.centre[1], p[2] - camera.centre[2]];
    return [
      dot(d, camera.right) * scale + size / 2,
      dot(d, camera.up) * scale + size / 2,
      dot(d, camera.dir),
    ];
  };
  for (const tri of tris) {
    const a = project(tri.a);
    const b = project(tri.b);
    const c = project(tri.c);
    const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (area <= 0) continue;
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const x1 = Math.min(size - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const y1 = Math.min(size - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        const w0 = ((b[0] - px) * (c[1] - py) - (b[1] - py) * (c[0] - px)) / area;
        const w1 = ((c[0] - px) * (a[1] - py) - (c[1] - py) * (a[0] - px)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * a[2] + w1 * b[2] + w2 * c[2];
        const at = y * size + x;
        if (z > depth[at]) {
          depth[at] = z;
          tag[at] = tri.tag;
        }
      }
    }
  }
  return { size, tag };
}

/** A square structuring element of `radius` pixels, separable. */
export function dilate(mask: Uint8Array, size: number, radius: number): Uint8Array {
  const pass = (src: Uint8Array, stepAlong: number, stepAcross: number): Uint8Array => {
    const out = new Uint8Array(src.length);
    for (let line = 0; line < size; line++) {
      for (let i = 0; i < size; i++) {
        if (!src[line * stepAcross + i * stepAlong]) continue;
        const from = Math.max(0, i - radius);
        const to = Math.min(size - 1, i + radius);
        for (let k = from; k <= to; k++) out[line * stepAcross + k * stepAlong] = 1;
      }
    }
    return out;
  };
  return pass(pass(mask, 1, size), size, 1);
}

export const VIEWS: readonly { name: string; yaw: number; pitch: number }[] = [
  { name: 'front', yaw: 0, pitch: 0 },
  { name: 'yaw+30', yaw: 30, pitch: 0 },
  { name: 'yaw-30', yaw: -30, pitch: 0 },
  { name: 'up30', yaw: 0, pitch: 30 },
  { name: 'down20', yaw: 0, pitch: -20 },
];

const isEye = (name: string): boolean => name.includes('__eyes_');
const ORIGIN_BAND = (band: string) => (name: string) => name.endsWith(`_${band}`);

/** Visible pixels of one eye in one view: front-most face is that eye, or nothing at all (a crack). */
export interface EyeView {
  view: string;
  eye: 'L' | 'R';
  visible: number;
}

interface Posed {
  tris: Tri[];
  eyeTris: Tri[];
  centres: Record<'L' | 'R', Vec>;
}

export class EyeProbe {
  private readonly band: (name: string) => boolean;
  private readonly head: number;
  /** Bind-pose x sign of every eye vertex: true is the left eye (+x, the model's left). */
  private readonly leftVertex = new Map<string, boolean[]>();

  constructor(
    readonly pack: DecodedPack,
    band = 'lod0',
  ) {
    this.band = ORIGIN_BAND(band);
    this.head = pack.nodes.findIndex((n) => n.name.startsWith('j05'));
    if (this.head < 0) throw new Error('gate 6: the pack has no j05 head joint');
    const meshes = pack.meshes.filter((m) => this.band(m.name) && isEye(m.name));
    if (meshes.length === 0) throw new Error(`gate 6: the pack has no ${band} eye mesh`);
  }

  private pose(clip: string | null, frame: number): Posed {
    const posed = evaluatePose(this.pack, clip, frame / FPS);
    const tris: Tri[] = [];
    const eyeTris: Tri[] = [];
    const sums: Record<'L' | 'R', { lo: Vec; hi: Vec }> = {
      L: { lo: [1e9, 1e9, 1e9], hi: [-1e9, -1e9, -1e9] },
      R: { lo: [1e9, 1e9, 1e9], hi: [-1e9, -1e9, -1e9] },
    };
    this.pack.meshes.forEach((mesh, m) => {
      if (!this.band(mesh.name)) return;
      const eye = isEye(mesh.name);
      mesh.primitives.forEach((primitive, p) => {
        if (!eye && !occludes(primitive.alphaMode)) return;
        const pos = posed[m].positions[p];
        for (let i = 0; i < primitive.indices.length; i += 3) {
          const ia = primitive.indices[i];
          const ib = primitive.indices[i + 1];
          const ic = primitive.indices[i + 2];
          const v = (k: number): Vec => [pos[k * 3], pos[k * 3 + 1], pos[k * 3 + 2]];
          let tag = TAG_OTHER;
          if (eye) {
            const x =
              (primitive.positions[ia * 3] +
                primitive.positions[ib * 3] +
                primitive.positions[ic * 3]) /
              3;
            tag = x > 0 ? TAG_EYE_L : TAG_EYE_R;
          }
          const tri = { a: v(ia), b: v(ib), c: v(ic), tag };
          if (eye) {
            eyeTris.push(tri);
            const box = sums[tag === TAG_EYE_L ? 'L' : 'R'];
            for (const q of [tri.a, tri.b, tri.c]) {
              for (let k = 0; k < 3; k++) {
                box.lo[k] = Math.min(box.lo[k], q[k]);
                box.hi[k] = Math.max(box.hi[k], q[k]);
              }
            }
          }
          tris.push(tri);
        }
      });
    });
    const mid = (b: { lo: Vec; hi: Vec }): Vec => [
      (b.lo[0] + b.hi[0]) / 2,
      (b.lo[1] + b.hi[1]) / 2,
      (b.lo[2] + b.hi[2]) / 2,
    ];
    return { tris, eyeTris, centres: { L: mid(sums.L), R: mid(sums.R) } };
  }

  /** Visible pixels per view and eye at one pose. */
  measure(clip: string | null, frame: number): EyeView[] {
    const posed = this.pose(clip, frame);
    const head: Mat4 = worldMatrices(this.pack, clip, frame / FPS)[this.head];
    const up: Vec = [head[4], head[5], head[6]];
    const forward: Vec = [head[8], head[9], head[10]];
    const out: EyeView[] = [];
    for (const eye of ['L', 'R'] as const) {
      const centre = posed.centres[eye];
      const near = (t: Tri) =>
        Math.hypot(t.a[0] - centre[0], t.a[1] - centre[1], t.a[2] - centre[2]) < 0.15;
      const tris = posed.tris.filter(near);
      const eyeOnly = posed.eyeTris.filter((t) => t.tag === (eye === 'L' ? TAG_EYE_L : TAG_EYE_R));
      const own = eye === 'L' ? TAG_EYE_L : TAG_EYE_R;
      for (const v of VIEWS) {
        const camera: Camera = { centre, ...viewBasis(up, forward, v.yaw, v.pitch) };
        const silhouette = rasterise(eyeOnly, camera, WINDOW_HALF_MM, PIXEL_MM);
        const mask = new Uint8Array(silhouette.tag.length);
        silhouette.tag.forEach((t, i) => (mask[i] = t === own ? 1 : 0));
        const window = dilate(mask, silhouette.size, Math.round(DILATE_MM / PIXEL_MM));
        const full = rasterise(tris, camera, WINDOW_HALF_MM, PIXEL_MM);
        let visible = 0;
        for (let i = 0; i < window.length; i++) {
          if (window[i] && (full.tag[i] === own || full.tag[i] === TAG_NONE)) visible++;
        }
        out.push({ view: v.name, eye, visible });
      }
    }
    return out;
  }
}

export interface Fractions {
  /** max over views and eyes of visible / open visible; the closed measure. */
  closed: number;
  /** min over views and eyes; the open measure. */
  open: number;
  mean: number;
  skipped: number;
}

/** The pose's visible areas as fractions of the same view's open reference. */
export function fractions(measured: readonly EyeView[], reference: readonly EyeView[]): Fractions {
  let closed = Number.NEGATIVE_INFINITY;
  let open = Number.POSITIVE_INFINITY;
  let sum = 0;
  let n = 0;
  let skipped = 0;
  measured.forEach((m, i) => {
    const ref = reference[i];
    if (ref.view !== m.view || ref.eye !== m.eye) throw new Error('gate 6: reference views differ');
    if (ref.visible < PIXEL_FLOOR) {
      skipped++;
      return;
    }
    const f = m.visible / ref.visible;
    closed = Math.max(closed, f);
    open = Math.min(open, f);
    sum += f;
    n++;
  });
  return { closed, open, mean: n ? sum / n : Number.NaN, skipped };
}

/** The decoded pack with every lid joint's rest pivot moved by `delta` metres (world), the bind kept consistent. */
export function withPivotShift(pack: DecodedPack, delta: Vec): DecodedPack {
  const rest = worldMatrices(pack, null, 0);
  const nodes = pack.nodes.map((n) => ({ ...n, translation: [...n.translation] as Vec }));
  const lids = new Set<number>();
  pack.nodes.forEach((n, i) => {
    if (/^j2[2-5]/.test(n.name)) lids.add(i);
  });
  for (const i of lids) {
    const parent = nodes[i].parent;
    const r = parent >= 0 ? rest[parent] : null;
    const local: Vec = r
      ? [
          r[0] * delta[0] + r[1] * delta[1] + r[2] * delta[2],
          r[4] * delta[0] + r[5] * delta[1] + r[6] * delta[2],
          r[8] * delta[0] + r[9] * delta[1] + r[10] * delta[2],
        ]
      : delta;
    nodes[i].translation = [
      nodes[i].translation[0] + local[0],
      nodes[i].translation[1] + local[1],
      nodes[i].translation[2] + local[2],
    ];
  }
  const skins = pack.skins.map((skin) => {
    const inverseBind = Float64Array.from(skin.inverseBind);
    skin.joints.forEach((joint, j) => {
      if (!lids.has(joint)) return;
      // The mesh space of a meshopt-quantised pack is scaled: the IBM's linear part carries the unit.
      const o = j * 16;
      const unit = Math.hypot(inverseBind[o], inverseBind[o + 1], inverseBind[o + 2]) || 1;
      const shift = new Float64Array([
        1,
        0,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        1,
        0,
        -delta[0] / unit,
        -delta[1] / unit,
        -delta[2] / unit,
        1,
      ]);
      const next = multiply(
        inverseBind.subarray(j * 16, j * 16 + 16) as Mat4,
        shift,
        new Float64Array(16),
      );
      inverseBind.set(next, j * 16);
    });
    return { ...skin, inverseBind };
  });
  return { ...pack, nodes, skins };
}
