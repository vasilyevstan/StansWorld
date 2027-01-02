import type { DecodedChannel, DecodedPack } from './decodedPack';

/** Column-major 4x4 (glTF). */
export type Mat4 = Float64Array;

/** A pack the evaluator cannot pose: an unknown clip or a cyclic node hierarchy. */
export class PoseEvaluationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PoseEvaluationError';
  }
}

export interface PosedMesh {
  node: number;
  name: string;
  /** World-space positions, one array per primitive, in the mesh's primitive order. */
  positions: Float32Array[];
}

function composeTrs(
  t: ArrayLike<number>,
  q: ArrayLike<number>,
  s: ArrayLike<number>,
  out: Mat4,
): Mat4 {
  const [x, y, z, w] = [q[0], q[1], q[2], q[3]];
  const n = Math.hypot(x, y, z, w) || 1;
  const [qx, qy, qz, qw] = [x / n, y / n, z / n, w / n];
  out[0] = (1 - 2 * (qy * qy + qz * qz)) * s[0];
  out[1] = 2 * (qx * qy + qz * qw) * s[0];
  out[2] = 2 * (qx * qz - qy * qw) * s[0];
  out[3] = 0;
  out[4] = 2 * (qx * qy - qz * qw) * s[1];
  out[5] = (1 - 2 * (qx * qx + qz * qz)) * s[1];
  out[6] = 2 * (qy * qz + qx * qw) * s[1];
  out[7] = 0;
  out[8] = 2 * (qx * qz + qy * qw) * s[2];
  out[9] = 2 * (qy * qz - qx * qw) * s[2];
  out[10] = (1 - 2 * (qx * qx + qy * qy)) * s[2];
  out[11] = 0;
  out[12] = t[0];
  out[13] = t[1];
  out[14] = t[2];
  out[15] = 1;
  return out;
}

export function multiply(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  out: Mat4 = new Float64Array(16),
): Mat4 {
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[column * 4 + k];
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

function slerp(a: ArrayLike<number>, b: ArrayLike<number>, f: number): number[] {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const sign = dot < 0 ? -1 : 1;
  dot *= sign;
  let wa = 1 - f;
  let wb = f;
  if (dot < 0.9995) {
    const angle = Math.acos(dot);
    const sin = Math.sin(angle);
    wa = Math.sin((1 - f) * angle) / sin;
    wb = Math.sin(f * angle) / sin;
  }
  const out = [0, 1, 2, 3].map((i) => wa * a[i] + wb * sign * b[i]);
  const n = Math.hypot(...out) || 1;
  return out.map((v) => v / n);
}

/** One channel at time `t` (seconds): LINEAR interpolates (slerp for rotations), STEP holds; the ends clamp. */
export function sampleChannel(channel: DecodedChannel, seconds: number): number[] {
  const { times, values, stride } = channel;
  const count = times.length;
  const at = (k: number) => Array.from(values.subarray(k * stride, (k + 1) * stride));
  if (count === 0) throw new Error('a channel without keys cannot be sampled');
  // Key times are float32, so a frame time such as 9/30 must be rounded the same way to land on its key.
  const t = Math.fround(seconds);
  if (t <= times[0]) return at(0);
  if (t >= times[count - 1]) return at(count - 1);
  let hi = 1;
  while (times[hi] <= t) hi++;
  const lo = hi - 1;
  if (channel.interpolation === 'STEP') return at(lo);
  const f = (t - times[lo]) / (times[hi] - times[lo]);
  const a = at(lo);
  const b = at(hi);
  return channel.path === 'rotation' ? slerp(a, b, f) : a.map((v, i) => v + (b[i] - v) * f);
}

/** The joint and node matrices of a pose: the rest transforms, overridden by the clip's tracks at `t`. */
export function worldMatrices(pack: DecodedPack, clip: string | null, t: number): Mat4[] {
  const local = pack.nodes.map((node) => ({
    t: [...node.translation],
    r: [...node.rotation],
    s: [...node.scale],
  }));
  if (clip !== null) {
    const animation = pack.animations.find((candidate) => candidate.name === clip);
    if (!animation) throw new PoseEvaluationError(`the pack has no clip "${clip}"`);
    for (const channel of animation.channels) {
      const target = local[channel.node];
      if (!target) continue;
      if (channel.path === 'translation') target.t = sampleChannel(channel, t);
      else if (channel.path === 'rotation') target.r = sampleChannel(channel, t);
      else if (channel.path === 'scale') target.s = sampleChannel(channel, t);
    }
  }
  const worlds = new Array<Mat4 | undefined>(pack.nodes.length);
  const resolve = (index: number, depth = 0): Mat4 => {
    const cached = worlds[index];
    if (cached) return cached;
    if (depth > pack.nodes.length) throw new PoseEvaluationError('the node hierarchy has a cycle');
    const { t: tr, r, s } = local[index];
    const matrix = composeTrs(tr, r, s, new Float64Array(16));
    const parent = pack.nodes[index].parent;
    const world = parent < 0 ? matrix : multiply(resolve(parent, depth + 1), matrix);
    worlds[index] = world;
    return world;
  };
  return pack.nodes.map((_, i) => resolve(i));
}

/**
 * Linear blend skinning of every mesh of the pack at time `t` of `clip` (null: the rest pose).
 * A skinned mesh ignores its own node's transform, as the glTF spec says; an unskinned mesh uses it.
 */
export function evaluatePose(pack: DecodedPack, clip: string | null, t: number): PosedMesh[] {
  const worlds = worldMatrices(pack, clip, t);
  const skinMatrices = pack.skins.map((skin) => {
    const out = new Float64Array(skin.joints.length * 16);
    skin.joints.forEach((joint, j) => {
      const ibm = skin.inverseBind.subarray(j * 16, j * 16 + 16);
      multiply(worlds[joint], ibm, out.subarray(j * 16, j * 16 + 16) as Mat4);
    });
    return out;
  });
  return pack.meshes.map((mesh) => ({
    node: mesh.node,
    name: mesh.name,
    positions: mesh.primitives.map((primitive) => {
      const count = primitive.positions.length / 3;
      const out = new Float32Array(count * 3);
      const matrices = mesh.skin >= 0 ? skinMatrices[mesh.skin] : null;
      const own = worlds[mesh.node];
      for (let v = 0; v < count; v++) {
        const x = primitive.positions[v * 3];
        const y = primitive.positions[v * 3 + 1];
        const z = primitive.positions[v * 3 + 2];
        let px = 0;
        let py = 0;
        let pz = 0;
        if (matrices) {
          for (let k = 0; k < 4; k++) {
            const w = primitive.weights[v * 4 + k];
            if (w === 0) continue;
            const m = primitive.joints[v * 4 + k] * 16;
            px +=
              w * (matrices[m] * x + matrices[m + 4] * y + matrices[m + 8] * z + matrices[m + 12]);
            py +=
              w *
              (matrices[m + 1] * x + matrices[m + 5] * y + matrices[m + 9] * z + matrices[m + 13]);
            pz +=
              w *
              (matrices[m + 2] * x + matrices[m + 6] * y + matrices[m + 10] * z + matrices[m + 14]);
          }
        } else {
          px = own[0] * x + own[4] * y + own[8] * z + own[12];
          py = own[1] * x + own[5] * y + own[9] * z + own[13];
          pz = own[2] * x + own[6] * y + own[10] * z + own[14];
        }
        out[v * 3] = px;
        out[v * 3 + 1] = py;
        out[v * 3 + 2] = pz;
      }
      return out;
    }),
  }));
}
