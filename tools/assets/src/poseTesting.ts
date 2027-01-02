import { type Accessor, Document, type Node } from '@gltf-transform/core';

export const CLIP_FRAMES: Readonly<Record<string, number>> = {
  idle: 120,
  lie_down: 45,
  sleep: 120,
  get_up: 45,
};

/** Unit quaternion for a rotation of `degrees` about X. */
const aboutX = (degrees: number): number[] => {
  const half = (degrees * Math.PI) / 360;
  return [Math.sin(half), 0, 0, Math.cos(half)];
};

/**
 * A small decoded pack that passes the clip gates: a joint chain under an Armature, one skin that
 * lists the joints, and the four clips (a spine rotation and a pelvis translation each, loops
 * that close). Each gate's liar is this document with one edit.
 */
export function clipDocument(): Document {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const accessor = (
    type: 'SCALAR' | 'VEC3' | 'VEC4' | 'MAT4',
    array: Float32Array<ArrayBuffer>,
  ): Accessor => doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const scene = doc.createScene('Scene');
  const armature = doc.createNode('Armature');
  scene.addChild(armature);
  const joints = new Map<string, Node>();
  let parent: Node = armature;
  for (const name of ['j00_root', 'j01_pelvis', 'j02_spine1', 'j05_head']) {
    const node = doc.createNode(name);
    parent.addChild(node);
    joints.set(name, node);
    parent = node;
  }
  const skin = doc.createSkin('Armature');
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const ibm = new Float32Array(joints.size * 16);
  [...joints.values()].forEach((joint, i) => {
    skin.addJoint(joint);
    ibm.set(identity, i * 16);
  });
  skin.setInverseBindMatrices(accessor('MAT4', ibm));

  for (const [name, frames] of Object.entries(CLIP_FRAMES)) {
    const times = Float32Array.from([0, Math.floor(frames / 2), frames], (frame) => frame / 30);
    const animation = doc.createAnimation(name);
    const track = (node: string, path: 'rotation' | 'translation', output: number[][]) => {
      const sampler = doc
        .createAnimationSampler()
        .setInterpolation('LINEAR')
        .setInput(accessor('SCALAR', times))
        .setOutput(
          accessor(path === 'rotation' ? 'VEC4' : 'VEC3', Float32Array.from(output.flat())),
        );
      animation
        .addSampler(sampler)
        .addChannel(
          doc
            .createAnimationChannel()
            .setTargetNode(joints.get(node)!)
            .setTargetPath(path)
            .setSampler(sampler),
        );
    };
    track('j02_spine1', 'rotation', [aboutX(0), aboutX(4), aboutX(0)]);
    track('j01_pelvis', 'translation', [
      [0, 0.5, 0],
      [0, 0.502, 0],
      [0, 0.5, 0],
    ]);
  }
  return doc;
}

/**
 * A skinned mesh with clips the way the build produces them, for the reader and the evaluator:
 * a joint chain with offsets, 24 vertices weighted across three joints, and an `idle` clip with a
 * key on every frame (rotations on two joints, a pelvis translation).
 */
export function skinnedDocument(): Document {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const accessor = (
    type: 'SCALAR' | 'VEC3' | 'VEC4' | 'MAT4',
    array: Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer>,
  ): Accessor => doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const scene = doc.createScene('Scene');
  const armature = doc.createNode('Armature');
  scene.addChild(armature);
  const offsets: [string, number][] = [
    ['j00_root', 0],
    ['j01_pelvis', 0.5],
    ['j02_spine1', 0.2],
    ['j05_head', 0.3],
  ];
  const joints: Node[] = [];
  const ibm = new Float32Array(offsets.length * 16);
  let parent: Node = armature;
  let height = 0;
  offsets.forEach(([name, local], i) => {
    const node = doc.createNode(name).setTranslation([0, local, 0]);
    parent.addChild(node);
    joints.push(node);
    parent = node;
    height += local;
    ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -height, 0, 1], i * 16);
  });
  const skin = doc.createSkin('Armature').setInverseBindMatrices(accessor('MAT4', ibm));
  joints.forEach((joint) => skin.addJoint(joint));

  const count = 24;
  const position = new Float32Array(count * 3);
  const jointIds = new Uint16Array(count * 4);
  const weights = new Float32Array(count * 4);
  const indices: number[] = [];
  for (let v = 0; v < count; v++) {
    const y = v / (count - 1);
    position.set([0.1 * (v % 4) - 0.15, y, 0.05 * ((v * 7) % 3)], v * 3);
    const lower = y < 0.5 ? 1 : y < 0.8 ? 2 : 3;
    jointIds.set([lower, lower - 1, 0, 0], v * 4);
    weights.set([0.7, 0.3, 0, 0], v * 4);
    if (v < count - 2) indices.push(v, v + 1, v + 2);
  }
  const primitive = doc
    .createPrimitive()
    .setAttribute('POSITION', accessor('VEC3', position))
    .setAttribute('JOINTS_0', accessor('VEC4', jointIds))
    .setAttribute('WEIGHTS_0', accessor('VEC4', weights))
    .setIndices(accessor('SCALAR', Uint16Array.from(indices)));
  scene.addChild(
    doc
      .createNode('body_lod0')
      .setMesh(doc.createMesh('body_lod0').addPrimitive(primitive))
      .setSkin(skin),
  );

  const frames = 31;
  const times = Float32Array.from({ length: frames }, (_, f) => f / 30);
  const animation = doc.createAnimation('idle');
  const track = (node: Node, path: 'rotation' | 'translation', output: number[][]) => {
    const sampler = doc
      .createAnimationSampler()
      .setInterpolation('LINEAR')
      .setInput(accessor('SCALAR', times))
      .setOutput(accessor(path === 'rotation' ? 'VEC4' : 'VEC3', Float32Array.from(output.flat())));
    animation
      .addSampler(sampler)
      .addChannel(
        doc.createAnimationChannel().setTargetNode(node).setTargetPath(path).setSampler(sampler),
      );
  };
  const wave = (f: number, cycles: number) => Math.sin((f / (frames - 1)) * Math.PI * 2 * cycles);
  const about = (axis: 0 | 1, degrees: number) => {
    const q = [0, 0, 0, Math.cos((degrees * Math.PI) / 360)];
    q[axis] = Math.sin((degrees * Math.PI) / 360);
    return q;
  };
  track(
    joints[2],
    'rotation',
    Array.from(times, (_, f) => about(0, 12 * wave(f, 1))),
  );
  track(
    joints[3],
    'rotation',
    Array.from(times, (_, f) => about(1, 15 * wave(f, 2))),
  );
  track(
    joints[1],
    'translation',
    Array.from(times, (_, f) => [0.01 * wave(f, 1), 0.5 + 0.004 * wave(f, 2), 0]),
  );
  return doc;
}
