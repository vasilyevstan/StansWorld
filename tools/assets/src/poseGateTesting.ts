import { type Accessor, Document, type Node } from '@gltf-transform/core';
import type { DecodedPack } from './decodedPack';

/** Frames of each clip of the synthetic pack. */
export const GATE_CLIP_FRAMES = { idle: 120, lie_down: 45, sleep: 150, get_up: 45 } as const;
export const TORSO_VERTICES = 1118;

type Quat = [number, number, number, number];
const aboutX = (rad: number): Quat => [Math.sin(rad / 2), 0, 0, Math.cos(rad / 2)];
const aboutZ = (rad: number): Quat => [0, 0, Math.sin(rad / 2), Math.cos(rad / 2)];

/** The pack with an unskinned node of this name put at index 0, every node index shifted (a decoy for prefix lookups). */
export function withFirstNode(
  pack: DecodedPack,
  name: string,
  translation: [number, number, number] = [0, 0, 0],
): DecodedPack {
  const up = (i: number) => (i < 0 ? i : i + 1);
  return {
    nodes: [
      { name, parent: -1, translation, rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
      ...pack.nodes.map((node) => ({ ...node, parent: up(node.parent) })),
    ],
    skins: pack.skins.map((skin) => ({ ...skin, joints: skin.joints.map(up) })),
    meshes: pack.meshes.map((mesh) => ({ ...mesh, node: up(mesh.node) })),
    animations: pack.animations.map((animation) => ({
      ...animation,
      channels: animation.channels.map((channel) => ({ ...channel, node: up(channel.node) })),
    })),
  };
}

/**
 * A synthetic pack that passes every pose gate, the way the real pack does: the joint chain
 * (pelvis, two spine joints, head, two arms), a lod0 body with 1,118 torso vertices and a glass dome,
 * and the four clips. The pelvis rolls from standing to lying on its left side, and its height is
 * solved at every key so the lowest vertex rests on the floor. Each liar is this document with one edit.
 */
export function poseGateDocument(): Document {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const accessor = (
    type: 'SCALAR' | 'VEC3' | 'VEC4' | 'MAT4',
    array: Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer>,
  ): Accessor => doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const scene = doc.createScene('Scene');
  const armature = doc.createNode('Armature');
  scene.addChild(armature);

  const layout: [name: string, parent: string | null, offset: [number, number, number]][] = [
    ['j00_root', null, [0, 0, 0]],
    ['j01_pelvis', 'j00_root', [0, 0.5, 0]],
    ['j02_spine1', 'j01_pelvis', [0, 0.2, 0]],
    ['j03_spine2', 'j02_spine1', [0, 0.2, 0]],
    ['j05_head', 'j03_spine2', [0, 0.3, 0]],
    ['j07_upper_arm_l', 'j03_spine2', [0.2, 0, 0]],
    ['j11_upper_arm_r', 'j03_spine2', [-0.2, 0, 0]],
    ['j22_lid_up_l', 'j05_head', [0.03, 0.04, 0.1]],
    ['j23_lid_lo_l', 'j05_head', [0.03, 0.04, 0.1]],
    ['j24_lid_up_r', 'j05_head', [-0.03, 0.04, 0.1]],
    ['j25_lid_lo_r', 'j05_head', [-0.03, 0.04, 0.1]],
  ];
  const nodes = new Map<string, Node>();
  const bind = new Map<string, [number, number, number]>();
  const ibm = new Float32Array(layout.length * 16);
  layout.forEach(([name, parent, offset], i) => {
    const node = doc.createNode(name).setTranslation(offset);
    (parent ? nodes.get(parent)! : armature).addChild(node);
    nodes.set(name, node);
    const base = parent ? bind.get(parent)! : [0, 0, 0];
    const world: [number, number, number] = [
      base[0] + offset[0],
      base[1] + offset[1],
      base[2] + offset[2],
    ];
    bind.set(name, world);
    ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -world[0], -world[1], -world[2], 1], i * 16);
  });
  const skin = doc.createSkin('Armature').setInverseBindMatrices(accessor('MAT4', ibm));
  layout.forEach(([name]) => skin.addJoint(nodes.get(name)!));
  const slot = (name: string) => layout.findIndex(([joint]) => joint === name);

  interface Vertex {
    at: [number, number, number];
    joints: [string, string];
    weights: [number, number];
    /** Stays out of every triangle: a lid patch is not part of the surface the transfer indexes. */
    loose?: boolean;
  }
  const body: Vertex[] = [];
  for (const x of [-0.2, 0.2]) {
    for (const y of [0, 0.5])
      body.push({ at: [x, y, 0], joints: ['j01_pelvis', 'j00_root'], weights: [1, 0] });
  }
  body.push({ at: [0.2, 0.9, 0], joints: ['j07_upper_arm_l', 'j00_root'], weights: [1, 0] });
  body.push({ at: [-0.2, 0.9, 0], joints: ['j11_upper_arm_r', 'j00_root'], weights: [1, 0] });
  for (let v = 0; v < TORSO_VERTICES; v++) {
    const y = 0.6 + (0.4 * ((v * 37) % 101)) / 100;
    const dominantLow = v % 2 === 0;
    body.push({
      at: [0.15 * Math.sin(v), y, 0.1 * Math.cos(v * 1.7)],
      joints: dominantLow ? ['j02_spine1', 'j03_spine2'] : ['j03_spine2', 'j02_spine1'],
      weights: [0.7, 0.3],
    });
  }
  const dome: Vertex[] = [];
  for (let v = 0; v < 24; v++) {
    const angle = (v / 24) * Math.PI * 2;
    dome.push({
      at: [0.12 * Math.cos(angle), 1.2 + 0.1 * Math.sin(angle), 0.12 * Math.sin(angle)],
      joints: ['j05_head', 'j00_root'],
      weights: [1, 0],
    });
  }
  const addMesh = (
    name: string,
    vertices: Vertex[],
    alphaMode: 'OPAQUE' | 'BLEND',
    twoSided = false,
    patches: number[] = [],
  ) => {
    const position = new Float32Array(vertices.length * 3);
    const jointIds = new Uint16Array(vertices.length * 4);
    const weights = new Float32Array(vertices.length * 4);
    const indices: number[] = [];
    vertices.forEach((vertex, v) => {
      position.set(vertex.at, v * 3);
      jointIds.set([slot(vertex.joints[0]), slot(vertex.joints[1]), 0, 0], v * 4);
      weights.set([vertex.weights[0], vertex.weights[1], 0, 0], v * 4);
      if (v >= 2 && ![v - 2, v - 1, v].some((i) => vertices[i].loose)) {
        indices.push(v - 2, v - 1, v);
        // The eye rasteriser culls back faces: a strip alternates its winding, so the eye and lids are two-sided.
        if (twoSided) indices.push(v - 2, v, v - 1);
      }
    });
    const material = doc.createMaterial(`${name}_material`).setAlphaMode(alphaMode);
    indices.push(...patches);
    const primitive = doc
      .createPrimitive()
      .setAttribute('POSITION', accessor('VEC3', position))
      .setAttribute('JOINTS_0', accessor('VEC4', jointIds))
      .setAttribute('WEIGHTS_0', accessor('VEC4', weights))
      .setIndices(accessor('SCALAR', Uint16Array.from(indices)))
      .setMaterial(material);
    scene.addChild(
      doc.createNode(name).setMesh(doc.createMesh(name).addPrimitive(primitive)).setSkin(skin),
    );
  };
  addMesh('body_lod0', body, 'OPAQUE');
  addMesh('dome_lod0', dome, 'BLEND');
  // A small skinned plate with a lod1 and a lod2 twin for gate 7; the torso's triangles are too large to index cheaply.
  const plate: Vertex[] = [
    [0.1, 0.8, 0],
    [0.15, 0.8, 0],
    [0.1, 0.85, 0.02],
    [0.15, 0.85, 0.02],
    [0.1, 0.9, 0],
    [0.15, 0.9, 0],
  ].map((at) => ({
    at: at as [number, number, number],
    joints: ['j05_head', 'j00_root'],
    weights: [1, 0],
  }));
  // The lod1 lids are faces of a lod1 body mesh (L58): here the plate carries nine lid-weighted vertices per lid joint.
  const lids: Vertex[] = [];
  // Hidden inside the plate like the real patches sit inside the head: a lid vertex far from every triangle would make the transfer's nearest search crawl.
  const hidden: Vertex[] = [];
  for (const joint of ['j22_lid_up_l', 'j23_lid_lo_l', 'j24_lid_up_r', 'j25_lid_lo_r']) {
    for (const d of [0, 0.01, 0.02]) {
      const at = (to: [number, number, number]): Vertex => ({
        at: to,
        joints: [joint, 'j00_root'],
        weights: [1, 0],
        loose: true,
      });
      hidden.push(
        at([0.11 + d, 0.82, 0.001]),
        at([0.11 + d, 0.83, 0.001]),
        at([0.11 + d, 0.84, 0.001]),
      );
    }
  }
  // The lod0 eye: a 12 mm quad on the head at each pivot, and the lids: curved sheets 14 mm in front of it that
  // turn about the eye centre (about x) and reach 68 to 150 degrees above (upper) or below (lower) its axis.
  const separator = (joint: string): Vertex[] =>
    [0, 1].map(() => ({
      at: [0, 0, 0],
      joints: [joint, 'j00_root'],
      weights: [1, 0],
      loose: true,
    }));
  const eyes: Vertex[] = [];
  for (const [joint, head] of [
    ['j22_lid_up_l', 'j05_head'],
    ['j24_lid_up_r', 'j05_head'],
  ]) {
    const [cx, cy, cz] = bind.get(joint)!;
    for (const [dx, dy] of [
      [-0.006, -0.006],
      [0.006, -0.006],
      [-0.006, 0.006],
      [0.006, 0.006],
    ])
      eyes.push({ at: [cx + dx, cy + dy, cz], joints: [head, 'j00_root'], weights: [1, 0] });
    eyes.push(...separator(head));
  }
  for (const [joint, sign] of [
    ['j22_lid_up_l', 1],
    ['j23_lid_lo_l', -1],
    ['j24_lid_up_r', 1],
    ['j25_lid_lo_r', -1],
  ] as const) {
    const [cx, cy, cz] = bind.get(joint)!;
    for (let k = 0; k <= 10; k++) {
      const elevation = ((60 + (60 * k) / 10) * Math.PI) / 180;
      for (const dx of [-0.028, 0.028])
        lids.push({
          at: [cx + dx, cy + sign * 0.017 * Math.sin(elevation), cz + 0.017 * Math.cos(elevation)],
          joints: [joint, 'j00_root'],
          weights: [1, 0],
        });
    }
    lids.push(...separator(joint));
  }
  // Each lod1 eye patch is 3 x 3 vertices (d over y), four quads of two triangles: 32 lid-only triangles (RV2).
  const patchTriangles = [0, 1, 2, 3].flatMap((patch) =>
    [0, 1, 3, 4].flatMap((cell) => {
      const a = plate.length + patch * 9 + cell;
      return [a, a + 3, a + 1, a + 1, a + 3, a + 4];
    }),
  );
  for (const band of ['lod0', 'lod1', 'lod2'])
    addMesh(
      `plate_${band}`,
      band === 'lod1' ? [...plate, ...hidden] : plate,
      'OPAQUE',
      false,
      band === 'lod1' ? patchTriangles : [],
    );
  addMesh('body__eyes_lod0', eyes, 'OPAQUE', true);
  addMesh('body__eyelids_lod0', lids, 'OPAQUE', true);

  // Height of the pelvis that puts the lowest vertex of the rolled body on the floor.
  const floorHeight = (roll: number): number => {
    let lowest = Number.POSITIVE_INFINITY;
    for (const vertex of [...body, ...dome]) {
      const pelvis = bind.get('j01_pelvis')!;
      const x = vertex.at[0] - pelvis[0];
      const y = vertex.at[1] - pelvis[1];
      lowest = Math.min(lowest, x * Math.sin(roll) + y * Math.cos(roll));
    }
    return -lowest;
  };

  const LYING = -Math.PI / 2;
  for (const [name, frames] of Object.entries(GATE_CLIP_FRAMES)) {
    const step = name === 'idle' ? 4 : name === 'sleep' ? 3 : 1;
    const keyFrames: number[] = [];
    for (let f = 0; f <= frames; f += step) keyFrames.push(f);
    const times = Float32Array.from(keyFrames, (f) => f / 30);
    const animation = doc.createAnimation(name);
    const track = (
      node: string,
      path: 'rotation' | 'translation',
      output: number[][],
      at: Float32Array<ArrayBuffer> = times,
    ) => {
      const sampler = doc
        .createAnimationSampler()
        .setInterpolation('LINEAR')
        .setInput(accessor('SCALAR', at))
        .setOutput(
          accessor(path === 'rotation' ? 'VEC4' : 'VEC3', Float32Array.from(output.flat())),
        );
      animation
        .addSampler(sampler)
        .addChannel(
          doc
            .createAnimationChannel()
            .setTargetNode(nodes.get(node)!)
            .setTargetPath(path)
            .setSampler(sampler),
        );
    };
    const roll = (f: number): number =>
      name === 'idle'
        ? 0
        : name === 'sleep'
          ? LYING
          : name === 'lie_down'
            ? (LYING * f) / frames
            : (LYING * (frames - f)) / frames;
    // One breath every 2 s awake and every 5 s asleep, at half the awake depth.
    const breath = (f: number): number => {
      const [period, depth] =
        name === 'idle' ? [60, 0.04] : name === 'sleep' ? [150, 0.02] : [1, 0];
      return (depth * (1 - Math.cos((2 * Math.PI * f) / period))) / 2;
    };
    track(
      'j01_pelvis',
      'rotation',
      keyFrames.map((f) => aboutZ(roll(f))),
    );
    track(
      'j01_pelvis',
      'translation',
      keyFrames.map((f) => [0, floorHeight(roll(f)), 0]),
    );
    track(
      'j02_spine1',
      'rotation',
      keyFrames.map((f) => aboutX(breath(f))),
    );
    // Lids: open when awake apart from one blink, closing in lie_down, shut asleep, opening in get_up.
    const closing: [frame: number, alpha: number][] =
      name === 'idle'
        ? [
            [0, 0],
            [64, 0],
            [68, 0.9],
            [72, 0],
            [frames, 0],
          ]
        : name === 'sleep'
          ? [
              [0, 1],
              [frames, 1],
            ]
          : Array.from({ length: frames / 5 + 1 }, (_, k): [number, number] => [
              k * 5,
              // The lids hold still for the first ten frames of the opening end, as the real lid keys do (lid_angles).
              Math.max(0, ((name === 'lie_down' ? k * 5 : frames - k * 5) - 10) / 35),
            ]);
    const lidTimes = Float32Array.from(closing, ([f]) => f / 30);
    for (const [joint, sign] of [
      ['j22_lid_up_l', 1],
      ['j23_lid_lo_l', -1],
      ['j24_lid_up_r', 1],
      ['j25_lid_lo_r', -1],
    ] as const)
      track(
        joint,
        'rotation',
        closing.map(([, alpha]) => aboutX((sign * 61 * alpha * Math.PI) / 180)),
        lidTimes,
      );
  }
  return doc;
}
