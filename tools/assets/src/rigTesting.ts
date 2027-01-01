import { type Accessor, Document, type Node, NodeIO } from '@gltf-transform/core';
import type { RigContract } from './gates/rig';
import type { GltfJson } from './gltfJson';
import { type LodBand, lodNodeName } from './lod';

const translation = (x: number, y: number, z: number) => [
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
  x,
  y,
  z,
  1,
];

/** A five-joint rig: arm and head hang off the spine; the arm is dropped at LOD1 and LOD2. */
export const testContract: RigContract = {
  version: 1,
  joints: [
    { name: 'j00_root', parent: null, ibm: translation(0, 0, 0) },
    { name: 'j01_hips', parent: 'j00_root', ibm: translation(0, -0.5, 0) },
    { name: 'j02_spine', parent: 'j01_hips', ibm: translation(0, -0.75, 0) },
    { name: 'j03_arm', parent: 'j02_spine', ibm: translation(-0.25, -1, 0) },
    { name: 'j04_head', parent: 'j02_spine', ibm: translation(0, -1.25, 0) },
  ],
  lods: {
    lod1: ['j00_root', 'j01_hips', 'j02_spine', 'j04_head'],
    lod2: ['j00_root', 'j01_hips', 'j04_head'],
  },
};

/** The joint order Blender writes into its single skin; it differs from the contract's. */
export const exportedOrder = ['j04_head', 'j03_arm', 'j00_root', 'j01_hips', 'j02_spine'];

/** The (joint, weight) pairs of one vertex, at most four. */
export type Influences = [joint: string, weight: number][];

const defaultVertices: Record<'lod0' | 'lod1' | 'lod2', Influences[]> = {
  lod0: [
    [
      ['j00_root', 0.5],
      ['j01_hips', 0.5],
    ],
    [['j02_spine', 1]],
    [
      ['j04_head', 0.25],
      ['j02_spine', 0.75],
    ],
    [
      ['j03_arm', 0.6],
      ['j02_spine', 0.4],
    ],
  ],
  lod1: [
    [
      ['j00_root', 0.5],
      ['j01_hips', 0.5],
    ],
    [['j02_spine', 1]],
    [
      ['j04_head', 0.25],
      ['j02_spine', 0.75],
    ],
    [
      ['j04_head', 0.6],
      ['j02_spine', 0.4],
    ],
  ],
  lod2: [
    [
      ['j00_root', 0.5],
      ['j01_hips', 0.5],
    ],
    [['j04_head', 1]],
    [
      ['j04_head', 0.25],
      ['j01_hips', 0.75],
    ],
    [
      ['j04_head', 0.6],
      ['j00_root', 0.4],
    ],
  ],
};

export interface RigDocumentOptions {
  bands?: ('lod0' | 'lod1' | 'lod2')[];
  vertices?: Partial<Record<LodBand, Influences[]>>;
  /** The exported skin's joints in order; defaults to {@link exportedOrder}. */
  exportedJoints?: string[];
  /** Extra joint nodes under the root joint that the contract does not list. */
  extraJoints?: string[];
  /** The catalog nodes under Parts; defaults to just `body`. */
  parts?: string[];
  /**
   * Give every mesh a 0.2 m quad that uses the whole texture (80 px/m on a 16 px map), with UVs,
   * normals, indices and this material, which is what the optimiser needs. Needs four vertices.
   */
  material?: string;
}

function vertexData(influences: Influences[], order: string[]) {
  const joints = new Uint8Array(influences.length * 4);
  const weights = new Float32Array(influences.length * 4);
  influences.forEach((vertex, v) => {
    vertex.forEach(([name, weight], slot) => {
      const index = order.indexOf(name);
      if (index < 0) throw new Error(`test rig: "${name}" is not in the exported skin`);
      joints[v * 4 + slot] = index;
      weights[v * 4 + slot] = weight;
    });
  });
  return { joints, weights };
}

/**
 * A document shaped like the Blender export: an Armature with the joint nodes, one skin with all
 * joints in Blender's order, and a `<part>_<band>` skinned mesh per LOD band under Parts > part.
 */
export function rigDocument(options: RigDocumentOptions = {}): Document {
  const bands = options.bands ?? ['lod0', 'lod1', 'lod2'];
  const exportedJoints = options.exportedJoints ?? exportedOrder;
  const doc = new Document();
  const buffer = doc.createBuffer();
  const accessor = (
    name: string,
    type: 'SCALAR' | 'VEC2' | 'VEC3' | 'VEC4' | 'MAT4',
    array: Float32Array<ArrayBuffer> | Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>,
  ): Accessor => doc.createAccessor(name).setType(type).setArray(array).setBuffer(buffer);

  const scene = doc.createScene('Scene');
  const armature = doc.createNode('Armature');
  const nodes = new Map<string, Node>();
  for (const joint of testContract.joints) {
    const node = doc.createNode(joint.name);
    nodes.set(joint.name, node);
    (joint.parent ? nodes.get(joint.parent)! : armature).addChild(node);
  }
  for (const name of options.extraJoints ?? []) {
    const node = doc.createNode(name);
    nodes.set(name, node);
    nodes.get('j00_root')!.addChild(node);
  }
  scene.addChild(armature);

  const ibm = new Float32Array(exportedJoints.length * 16);
  const skin = doc.createSkin('Armature');
  exportedJoints.forEach((name, i) => {
    skin.addJoint(nodes.get(name)!);
    ibm.set(
      testContract.joints.find((joint) => joint.name === name)?.ibm ?? translation(0, 0, 0),
      i * 16,
    );
  });
  skin.setInverseBindMatrices(accessor('ibm', 'MAT4', ibm));

  const parts = doc.createNode('Parts');
  scene.addChild(parts);
  const material = options.material ? doc.createMaterial(options.material) : null;
  for (const partName of options.parts ?? ['body']) {
    const part = doc.createNode(partName);
    parts.addChild(part);
    for (const band of bands) {
      const { joints, weights } = vertexData(
        options.vertices?.[band] ?? defaultVertices[band],
        exportedJoints,
      );
      if (material && weights.length !== 16) {
        throw new Error('test rig: a textured mesh needs four vertices');
      }
      const position = material
        ? new Float32Array([0, 0, 0, 0.2, 0, 0, 0.2, 0.2, 0, 0, 0.2, 0])
        : new Float32Array((weights.length / 4) * 3);
      const primitive = doc
        .createPrimitive()
        .setAttribute('POSITION', accessor(`position_${band}`, 'VEC3', position))
        .setAttribute('JOINTS_0', accessor(`joints_${band}`, 'VEC4', joints))
        .setAttribute('WEIGHTS_0', accessor(`weights_${band}`, 'VEC4', weights));
      if (material) {
        primitive
          .setAttribute(
            'TEXCOORD_0',
            accessor('uv', 'VEC2', new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])),
          )
          .setAttribute(
            'NORMAL',
            accessor('normals', 'VEC3', new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])),
          )
          .setIndices(accessor('indices', 'SCALAR', new Uint16Array([0, 1, 2, 0, 2, 3])))
          .setMaterial(material);
      }
      const name = lodNodeName(partName, band);
      part.addChild(
        doc.createNode(name).setMesh(doc.createMesh(name).addPrimitive(primitive)).setSkin(skin),
      );
    }
  }

  const sampler = doc
    .createAnimationSampler()
    .setInput(accessor('times', 'SCALAR', new Float32Array([0, 1])))
    .setOutput(accessor('head_offsets', 'VEC3', new Float32Array([0, 0, 0, 0, 0.01, 0])))
    .setInterpolation('LINEAR');
  const channel = doc
    .createAnimationChannel()
    .setTargetNode(nodes.get('j04_head')!)
    .setTargetPath('translation')
    .setSampler(sampler);
  doc.createAnimation('idle').addSampler(sampler).addChannel(channel);
  return doc;
}

export function node(doc: Document, name: string): Node {
  const found = doc
    .getRoot()
    .listNodes()
    .find((candidate) => candidate.getName() === name);
  if (!found) throw new Error(`test rig: no node named "${name}"`);
  return found;
}

export async function toJson(doc: Document): Promise<GltfJson> {
  const { json } = await new NodeIO().writeJSON(doc);
  return json as unknown as GltfJson;
}
