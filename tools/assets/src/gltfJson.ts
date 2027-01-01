/** The small part of glTF JSON the gates read. It is identical before and after compression. */
export interface GltfNode {
  name?: string;
  children?: number[];
  mesh?: number;
  skin?: number;
  translation?: number[];
  rotation?: number[];
  scale?: number[];
}

export interface GltfJson {
  scenes?: { nodes?: number[] }[];
  nodes?: GltfNode[];
  meshes?: {
    name?: string;
    primitives: { attributes: Record<string, number>; indices?: number; mode?: number }[];
  }[];
  accessors?: { count: number }[];
  skins?: { joints: number[]; inverseBindMatrices?: number }[];
  animations?: { channels: { target: { node?: number; path: string } }[] }[];
  images?: { uri?: string; mimeType?: string; bufferView?: number }[];
  buffers?: { uri?: string; extensions?: Record<string, unknown> }[];
  bufferViews?: { buffer: number; extensions?: Record<string, unknown> }[];
  textures?: {
    source?: number;
    extensions?: { KHR_texture_basisu?: { source?: number } } & Record<string, unknown>;
  }[];
  materials?: GltfMaterial[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
}

export interface GltfTextureInfo {
  index: number;
}

export interface GltfMaterial {
  name?: string;
  pbrMetallicRoughness?: {
    baseColorTexture?: GltfTextureInfo;
    metallicRoughnessTexture?: GltfTextureInfo;
  };
  normalTexture?: GltfTextureInfo;
  occlusionTexture?: GltfTextureInfo;
  emissiveTexture?: GltfTextureInfo;
  extensions?: { STANSWORLD_tint_mask?: { tintMaskTexture?: GltfTextureInfo } } & Record<
    string,
    unknown
  >;
}

export function nodesOf(json: GltfJson): GltfNode[] {
  return json.nodes ?? [];
}

export function nodeName(json: GltfJson, index: number): string {
  return nodesOf(json)[index]?.name ?? `#${index}`;
}

export function childrenOf(json: GltfJson, index: number): number[] {
  return nodesOf(json)[index]?.children ?? [];
}

export function findNodes(json: GltfJson, name: string): number[] {
  const found: number[] = [];
  nodesOf(json).forEach((node, index) => {
    if (node.name === name) found.push(index);
  });
  return found;
}

export function parentMap(json: GltfJson): Map<number, number> {
  const parents = new Map<number, number>();
  nodesOf(json).forEach((node, index) => {
    for (const child of node.children ?? []) parents.set(child, index);
  });
  return parents;
}

/** Triangles of a mesh; only plain triangle lists are supported, anything else is a build error. */
export function triangleCount(json: GltfJson, meshIndex: number): number {
  const accessors = json.accessors ?? [];
  let triangles = 0;
  for (const primitive of json.meshes?.[meshIndex]?.primitives ?? []) {
    if ((primitive.mode ?? 4) !== 4) throw new Error(`mesh ${meshIndex} is not a triangle list`);
    const source = primitive.indices ?? primitive.attributes.POSITION;
    triangles += Math.floor(accessors[source].count / 3);
  }
  return triangles;
}

const IDENTITY_TRS = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } as const;

export function isIdentityTransform(node: GltfNode, tolerance = 1e-5): boolean {
  return (['translation', 'rotation', 'scale'] as const).every((key) => {
    const value = node[key];
    return (
      !value ||
      value.every((component, i) => Math.abs(component - IDENTITY_TRS[key][i]) <= tolerance)
    );
  });
}
