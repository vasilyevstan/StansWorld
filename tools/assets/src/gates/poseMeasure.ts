import type { DecodedPack } from '../decodedPack';
import { evaluatePose, worldMatrices } from '../poseEvaluator';
import { PELVIS } from './clips';

export const FPS = 30;
export const CLIPS = ['idle', 'lie_down', 'sleep', 'get_up'] as const;
export type ClipName = (typeof CLIPS)[number];

const isLid = (name: string): boolean => name.includes('eyelids');

/** The pack reduced to its lod0 meshes: the pose gates judge what the game draws near, and it is cheaper to pose. */
export function lod0Pack(pack: DecodedPack): DecodedPack {
  return { ...pack, meshes: pack.meshes.filter((mesh) => mesh.name.endsWith('_lod0')) };
}

/** Percentile rule of the whole slice: sorted[min(n - 1, floor(n * q))]. */
export function percentile(values: readonly number[], q: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

export interface Lowest {
  /** Lowest vertex of every visible lod0 mesh (opaque, cutout and glass), in mm. */
  visible: number;
  /** Lowest vertex of the opaque meshes, in mm. */
  opaque: number;
}

/** One pose of the lod0 band, posed once and measured many ways. */
export class PoseSampler {
  readonly lod0: DecodedPack;
  private readonly cache = new Map<string, Float32Array[]>();
  private readonly lidMask: boolean[];

  constructor(readonly pack: DecodedPack) {
    this.lod0 = lod0Pack(pack);
    this.lidMask = this.lod0.meshes.flatMap((mesh) => mesh.primitives.map(() => isLid(mesh.name)));
  }

  /** Posed positions (Y up, metres) of every lod0 primitive, in pack order. */
  positions(clip: string, frame: number): Float32Array[] {
    const key = `${clip}@${frame}`;
    let posed = this.cache.get(key);
    if (!posed) {
      posed = evaluatePose(this.lod0, clip, frame / FPS).flatMap((mesh) => mesh.positions);
      this.cache.set(key, posed);
    }
    return posed;
  }

  lowest(clip: string, frame: number): Lowest {
    const posed = this.positions(clip, frame);
    let visible = Number.POSITIVE_INFINITY;
    let opaque = Number.POSITIVE_INFINITY;
    let at = 0;
    for (const mesh of this.lod0.meshes) {
      for (const primitive of mesh.primitives) {
        const p = posed[at++];
        let low = Number.POSITIVE_INFINITY;
        for (let i = 1; i < p.length; i += 3) low = Math.min(low, p[i]);
        visible = Math.min(visible, low);
        if (primitive.alphaMode === 'OPAQUE') opaque = Math.min(opaque, low);
      }
    }
    return { visible: visible * 1000, opaque: opaque * 1000 };
  }

  /** The largest distance in mm between the same vertex in two poses; the lids are left out when asked. */
  maxDistance(a: [string, number], b: [string, number], withoutLids: boolean): number {
    const pa = this.positions(...a);
    const pb = this.positions(...b);
    let worst = 0;
    pa.forEach((first, prim) => {
      if (withoutLids && this.lidMask[prim]) return;
      const second = pb[prim];
      for (let i = 0; i < first.length; i += 3) {
        worst = Math.max(
          worst,
          Math.hypot(
            first[i] - second[i],
            first[i + 1] - second[i + 1],
            first[i + 2] - second[i + 2],
          ),
        );
      }
    });
    return worst * 1000;
  }

  /** World position in mm of the joint with this exact name at a pose. */
  joint(clip: string, frame: number, name: string): [number, number, number] {
    const index = jointIndex(this.pack, name);
    const m = worldMatrices(this.pack, clip, frame / FPS)[index];
    return [m[12] * 1000, m[13] * 1000, m[14] * 1000];
  }
}

/** The joints the pose gates measure, by their exact names in the rig contract. */
export const GATE_JOINTS = {
  pelvis: PELVIS,
  head: 'j05_head',
  armLeft: 'j07_upper_arm_l',
  armRight: 'j11_upper_arm_r',
} as const;

/**
 * The node of a joint a gate measures: exactly one node carries this exact name and it is a joint of the skin
 * of the lod0 meshes. A missing, duplicated or unskinned name throws, so a build never measures a look-alike.
 */
export function jointIndex(pack: DecodedPack, name: string): number {
  const found = pack.nodes.flatMap((node, i) => (node.name === name ? [i] : []));
  if (found.length !== 1) {
    throw new Error(`the pack has ${found.length} nodes named ${name}, expected exactly one`);
  }
  const skins = new Set(lod0Pack(pack).meshes.map((mesh) => mesh.skin));
  if (![...skins].some((skin) => skin >= 0 && pack.skins[skin].joints.includes(found[0]))) {
    throw new Error(`${name} is not a joint of the lod0 skin`);
  }
  return found[0];
}

/** Length of a clip in seconds: the last key of any of its tracks. */
export function clipSeconds(pack: DecodedPack, clip: string): number {
  const animation = pack.animations.find((candidate) => candidate.name === clip);
  let end = 0;
  for (const channel of animation?.channels ?? []) {
    end = Math.max(end, channel.times[channel.times.length - 1] ?? 0);
  }
  return end;
}

export const clipFrames = (pack: DecodedPack, clip: string): number =>
  Math.round(clipSeconds(pack, clip) * FPS);

/** The frames that carry a key on any track of the clip, sorted. */
export function keyFrames(pack: DecodedPack, clip: string): number[] {
  const frames = new Set<number>();
  for (const channel of pack.animations.find((candidate) => candidate.name === clip)?.channels ??
    []) {
    for (const t of channel.times) frames.add(Math.round(t * FPS));
  }
  return [...frames].sort((a, b) => a - b);
}

/** Vertex indices, per lod0 primitive, whose heaviest joint is one of the named joints. */
export function dominantOn(
  pack: DecodedPack,
  jointNames: readonly string[],
): { primitive: number; vertex: number }[] {
  const out: { primitive: number; vertex: number }[] = [];
  let at = 0;
  for (const mesh of lod0Pack(pack).meshes) {
    const skin = pack.skins[mesh.skin];
    const names = skin ? skin.joints.map((node) => pack.nodes[node].name) : [];
    for (const primitive of mesh.primitives) {
      for (let v = 0; v < primitive.positions.length / 3; v++) {
        let best = 0;
        for (let k = 1; k < 4; k++)
          if (primitive.weights[v * 4 + k] > primitive.weights[v * 4 + best]) best = k;
        if (
          primitive.weights[v * 4 + best] > 0 &&
          jointNames.includes(names[primitive.joints[v * 4 + best]])
        ) {
          out.push({ primitive: at, vertex: v });
        }
      }
      at++;
    }
  }
  return out;
}

export interface Surface {
  /** Per-vertex peak-to-peak over one loop, in mm: the largest distance between two of its positions. */
  peakToPeak: number[];
  /** Mean distance from the first frame over the vertices, per frame, in mm. */
  meanFromStart: number[];
}

/** How far a set of vertices moves over the frames 0 .. frames - 1 of a loop. */
export function surfaceMotion(
  sampler: PoseSampler,
  clip: string,
  frames: number,
  vertices: { primitive: number; vertex: number }[],
): Surface {
  const series = Array.from({ length: frames }, (_, f) => sampler.positions(clip, f));
  const peakToPeak: number[] = [];
  const meanFromStart = new Array<number>(frames).fill(0);
  for (const { primitive, vertex } of vertices) {
    const at = vertex * 3;
    let widest = 0;
    for (let a = 0; a < frames; a++) {
      const pa = series[a][primitive];
      meanFromStart[a] +=
        Math.hypot(
          pa[at] - series[0][primitive][at],
          pa[at + 1] - series[0][primitive][at + 1],
          pa[at + 2] - series[0][primitive][at + 2],
        ) * 1000;
      for (let b = a + 1; b < frames; b++) {
        const pb = series[b][primitive];
        widest = Math.max(
          widest,
          Math.hypot(pa[at] - pb[at], pa[at + 1] - pb[at + 1], pa[at + 2] - pb[at + 2]),
        );
      }
    }
    peakToPeak.push(widest * 1000);
  }
  return {
    peakToPeak,
    meanFromStart: meanFromStart.map((sum) => sum / Math.max(1, vertices.length)),
  };
}

/**
 * Breaths in a cyclic series: its local maxima whose prominence is at least half the range. A maximum is
 * as prominent as it stands above the higher of the two lowest points it reaches before meeting a higher point.
 */
export function breathCount(series: readonly number[]): number {
  const n = series.length;
  const range = Math.max(...series) - Math.min(...series);
  if (!(range > 0)) return 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    const value = series[i];
    if (!(value > series[(i + n - 1) % n] && value >= series[(i + 1) % n])) continue;
    const reach = (step: number): number => {
      let low = value;
      for (let k = 1; k < n; k++) {
        const x = series[(i + step * k + n * k) % n];
        if (x > value) break;
        low = Math.min(low, x);
      }
      return low;
    };
    if (value - Math.max(reach(1), reach(-1)) >= 0.5 * range) count++;
  }
  return count;
}
