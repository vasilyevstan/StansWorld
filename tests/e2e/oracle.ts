// The Node-side oracle of the character runtime tests: everything is read from the committed glTF
// (through the pipeline's own reader) and from the KTX2 headers, never from the runtime's own
// bookkeeping. Pure of Playwright, so a unit test could load it.
import { readFileSync } from 'node:fs';
import { Matrix4, Quaternion, Vector3 } from 'three';
import type { Animation, Document, Node as GltfNode } from '@gltf-transform/core';
import { createIO } from '../../tools/assets/src/loader';

export type Band = 'lodH' | 'lod0' | 'lod1' | 'lod2';
export const BANDS: readonly Band[] = ['lodH', 'lod0', 'lod1', 'lod2'];
export type Vec3 = [number, number, number];

export interface Oracle {
  parts: string[];
  clips: string[];
  keyTimes(clip: string): number[];
  jointNames(band: Band): string[];
  // Joint positions relative to the glTF scene root at time t of a clip (clamped to the clip).
  jointPositions(band: Band, clip: string | undefined, t: number): Record<string, Vec3>;
  // The quaternion (x, y, z, w) of one joint's local rotation at time t of a clip.
  jointRotation(
    clip: string | undefined,
    joint: string,
    t: number,
  ): [number, number, number, number];
  // Distinct material classes the selected parts of a band draw with (one draw call each).
  classCount(band: Band, parts?: readonly string[]): number;
  // Triangles of the selected parts of a band.
  triangles(band: Band, parts?: readonly string[]): number;
  partCount(band: Band, parts?: readonly string[]): number;
  textureUris(): string[];
}

type Track = {
  path: 'translation' | 'rotation' | 'scale';
  times: Float32Array;
  values: Float32Array;
};

function sample(track: Track, t: number): number[] {
  const { times, values, path } = track;
  const width = path === 'rotation' ? 4 : 3;
  const at = (i: number) => Array.from(values.subarray(i * width, (i + 1) * width));
  if (t <= times[0]) return at(0);
  if (t >= times[times.length - 1]) return at(times.length - 1);
  let i = 0;
  while (times[i + 1] < t) i++;
  const f = (t - times[i]) / (times[i + 1] - times[i]);
  const a = at(i);
  const b = at(i + 1);
  if (path === 'rotation') {
    const q = new Quaternion(...(a as [number, number, number, number])).slerp(
      new Quaternion(...(b as [number, number, number, number])),
      f,
    );
    return [q.x, q.y, q.z, q.w];
  }
  return a.map((v, k) => v + (b[k] - v) * f);
}

const MASK_CLASS = { OPAQUE: 'opaque', MASK: 'cutout', BLEND: 'glass' } as const;

export async function loadOracle(gltfPath: string): Promise<Oracle> {
  const document: Document = await (await createIO()).read(gltfPath);
  const root = document.getRoot();
  const nodesByName = new Map(root.listNodes().map((n) => [n.getName(), n]));
  const parts =
    nodesByName
      .get('Parts')
      ?.listChildren()
      .map((c) => c.getName()) ?? [];
  const animationOf = (clip: string | undefined): Animation | undefined =>
    clip === undefined ? undefined : root.listAnimations().find((a) => a.getName() === clip);
  const tracksOf = (clip: string | undefined) => {
    const out = new Map<GltfNode, Track[]>();
    for (const channel of animationOf(clip)?.listChannels() ?? []) {
      const node = channel.getTargetNode();
      const sampler = channel.getSampler();
      if (!node || !sampler) continue;
      const track: Track = {
        path: channel.getTargetPath() as Track['path'],
        times: sampler.getInput()?.getArray() as Float32Array,
        values: sampler.getOutput()?.getArray() as Float32Array,
      };
      out.set(node, [...(out.get(node) ?? []), track]);
    }
    return out;
  };
  const meshNode = (part: string, band: Band) => nodesByName.get(`${part}_${band}`);
  const selected = (band: Band, wanted?: readonly string[]) =>
    parts
      .filter((p) => !wanted || wanted.includes(p))
      .map((p) => meshNode(p, band))
      .filter((n): n is GltfNode => n !== undefined);

  const jointPositions = (band: Band, clip: string | undefined, t: number) => {
    const tracks = tracksOf(clip);
    const world = new Map<GltfNode, Matrix4>();
    const walk = (node: GltfNode, parent: Matrix4) => {
      const translation = new Vector3(...node.getTranslation());
      const rotation = new Quaternion(...node.getRotation());
      const scale = new Vector3(...node.getScale());
      for (const track of tracks.get(node) ?? []) {
        const v = sample(track, t);
        if (track.path === 'translation') translation.set(v[0], v[1], v[2]);
        else if (track.path === 'rotation') rotation.set(v[0], v[1], v[2], v[3]);
        else scale.set(v[0], v[1], v[2]);
      }
      const m = new Matrix4().multiplyMatrices(
        parent,
        new Matrix4().compose(translation, rotation, scale),
      );
      world.set(node, m);
      for (const child of node.listChildren()) walk(child, m);
    };
    for (const top of root.getDefaultScene()?.listChildren() ?? []) walk(top, new Matrix4());
    const skin = meshNode(parts[0], band)?.getSkin();
    const out: Record<string, Vec3> = {};
    for (const joint of skin?.listJoints() ?? []) {
      const e = (world.get(joint) as Matrix4).elements;
      out[joint.getName()] = [e[12], e[13], e[14]];
    }
    return out;
  };

  return {
    parts,
    clips: root.listAnimations().map((a) => a.getName()),
    keyTimes(clip) {
      const times = new Set<number>();
      for (const channel of animationOf(clip)?.listChannels() ?? [])
        for (const t of channel.getSampler()?.getInput()?.getArray() ?? []) times.add(t);
      return [...times].sort((a, b) => a - b);
    },
    jointNames: (band) =>
      (meshNode(parts[0], band)?.getSkin()?.listJoints() ?? []).map((j) => j.getName()),
    jointPositions,
    jointRotation(clip, joint, t) {
      const node = nodesByName.get(joint) as GltfNode;
      const track = (tracksOf(clip).get(node) ?? []).find((x) => x.path === 'rotation');
      const v = track ? sample(track, t) : node.getRotation();
      return [v[0], v[1], v[2], v[3]];
    },
    classCount(band, wanted) {
      const classes = new Set<string>();
      for (const node of selected(band, wanted))
        for (const primitive of node.getMesh()?.listPrimitives() ?? [])
          classes.add(MASK_CLASS[primitive.getMaterial()?.getAlphaMode() ?? 'OPAQUE']);
      return classes.size;
    },
    triangles(band, wanted) {
      let total = 0;
      for (const node of selected(band, wanted))
        for (const primitive of node.getMesh()?.listPrimitives() ?? [])
          total += (primitive.getIndices()?.getCount() ?? 0) / 3;
      return total;
    },
    partCount: (band, wanted) => selected(band, wanted).length,
    textureUris: () => root.listTextures().map((t) => t.getURI()),
  };
}

// The KTX2 header fields the byte oracle needs (spec: vkFormat, type size, pixel width and
// height, depth, layers, faces, level count).
export function ktx2Layout(file: string): { width: number; height: number; levels: number } {
  const bytes = readFileSync(file);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    width: view.getUint32(20, true),
    height: view.getUint32(24, true),
    levels: view.getUint32(40, true),
  };
}

// Bytes a uploaded texture of the given page-reported format holds: blocks for a compressed
// format, four bytes a texel for RGBA8, over `levels` levels.
const BLOCK_BYTES: Record<string, number> = {
  ASTC_4x4: 16,
  BC7: 16,
  BC3: 16,
  BC1: 8,
  ETC2_RGBA: 16,
  ETC2_RGB: 8,
  ETC1: 8,
};
export function expectedTextureBytes(
  format: string,
  width: number,
  height: number,
  levels: number,
): number {
  let total = 0;
  for (let level = 0; level < levels; level++) {
    const w = Math.max(1, width >> level);
    const h = Math.max(1, height >> level);
    total +=
      format === 'RGBA8'
        ? w * h * 4
        : Math.ceil(w / 4) * Math.ceil(h / 4) * (BLOCK_BYTES[format] ?? Number.NaN);
  }
  return total;
}
