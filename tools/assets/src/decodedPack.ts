import type { Accessor, Document } from '@gltf-transform/core';

/** A node as the runtime sees it: name, parent and the local transform (glTF column-major, Y up). */
export interface DecodedNode {
  name: string;
  parent: number;
  translation: [number, number, number];
  rotation: [number, number, number, number];
  scale: [number, number, number];
}

export interface DecodedSkin {
  /** Node indices, in the order the skin lists them (the order JOINTS_0 indexes). */
  joints: number[];
  /** 16 numbers per joint, glTF column-major. */
  inverseBind: Float64Array;
}

export interface DecodedPrimitive {
  positions: Float32Array;
  /** Four joint indices per vertex, into the skin's joint list. */
  joints: Uint16Array;
  weights: Float32Array;
  indices: Uint32Array;
  material: string;
  alphaMode: 'OPAQUE' | 'MASK' | 'BLEND';
  alphaCutoff: number;
}

export interface DecodedMesh {
  node: number;
  name: string;
  /** Index into `skins`, or -1 for an unskinned mesh. */
  skin: number;
  primitives: DecodedPrimitive[];
}

export interface DecodedChannel {
  node: number;
  path: 'translation' | 'rotation' | 'scale' | 'weights';
  interpolation: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
  times: Float32Array;
  values: Float32Array;
  /** Components per output element (3 for translation, 4 for rotation). */
  stride: number;
}

export interface DecodedAnimation {
  name: string;
  channels: DecodedChannel[];
}

/** What a client holds after it decoded a pack: plain numbers, no codec, no compression. */
export interface DecodedPack {
  nodes: DecodedNode[];
  skins: DecodedSkin[];
  meshes: DecodedMesh[];
  animations: DecodedAnimation[];
}

const componentsOf = (type: string): number =>
  ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 })[type] ?? 1;

/** Every element of an accessor as floats (integer types normalised the way the accessor says). */
function floats(accessor: Accessor | null): Float32Array {
  if (!accessor) return new Float32Array(0);
  const stride = componentsOf(accessor.getType());
  const out = new Float32Array(accessor.getCount() * stride);
  const scratch = new Array<number>(stride).fill(0);
  for (let i = 0; i < accessor.getCount(); i++) {
    accessor.getElement(i, scratch);
    out.set(scratch, i * stride);
  }
  return out;
}

/**
 * Read a document that gltf-transform decoded (meshopt filters and quantisation undone by the
 * accessors' own normalisation) into plain arrays. It is the one reader the pose gates use, for
 * the optimised pack and for the build's uncompressed intermediate alike.
 */
export function readDecodedPack(doc: Document): DecodedPack {
  const root = doc.getRoot();
  const nodeList = root.listNodes();
  const index = new Map(nodeList.map((node, i) => [node, i]));
  const nodes = nodeList.map((node): DecodedNode => ({
    name: node.getName(),
    parent: index.get(node.getParentNode() as never) ?? -1,
    translation: node.getTranslation(),
    rotation: node.getRotation(),
    scale: node.getScale(),
  }));
  const skinList = root.listSkins();
  const skins = skinList.map((skin): DecodedSkin => ({
    joints: skin.listJoints().map((joint) => index.get(joint) ?? -1),
    inverseBind: Float64Array.from(floats(skin.getInverseBindMatrices())),
  }));
  const meshes: DecodedMesh[] = [];
  for (const node of nodeList) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const skin = node.getSkin();
    meshes.push({
      node: index.get(node) ?? -1,
      name: node.getName(),
      skin: skin ? skinList.indexOf(skin) : -1,
      primitives: mesh.listPrimitives().map((primitive): DecodedPrimitive => {
        const indices = primitive.getIndices();
        const positions = floats(primitive.getAttribute('POSITION'));
        const material = primitive.getMaterial();
        return {
          positions,
          joints: Uint16Array.from(floats(primitive.getAttribute('JOINTS_0'))),
          weights: floats(primitive.getAttribute('WEIGHTS_0')),
          indices: indices
            ? Uint32Array.from(floats(indices))
            : Uint32Array.from({ length: positions.length / 3 }, (_, i) => i),
          material: material?.getName() ?? '',
          alphaMode: material?.getAlphaMode() ?? 'OPAQUE',
          alphaCutoff: material?.getAlphaCutoff() ?? 0.5,
        };
      }),
    });
  }
  const animations = root.listAnimations().map((animation): DecodedAnimation => ({
    name: animation.getName(),
    channels: animation.listChannels().map((channel): DecodedChannel => {
      const sampler = channel.getSampler();
      const path = channel.getTargetPath() as DecodedChannel['path'];
      return {
        node: index.get(channel.getTargetNode() as never) ?? -1,
        path,
        interpolation: sampler?.getInterpolation() ?? 'LINEAR',
        times: floats(sampler?.getInput() ?? null),
        values: floats(sampler?.getOutput() ?? null),
        stride: path === 'rotation' ? 4 : path === 'weights' ? 1 : 3,
      };
    }),
  }));
  return { nodes, skins, meshes, animations };
}
