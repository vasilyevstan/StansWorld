import { type GltfJson, type GltfNode } from './gltfJson';
import { type LodBand, lodNodeName } from './lod';

export interface PartSpec {
  node: string;
  triangles?: Partial<Record<LodBand, number>>;
  /** Detail children `<node>__<detail>_<band>`, one per band in `detailBands`. */
  details?: string[];
}

/** A glTF JSON shaped like a character pack: Parts, catalog nodes, one skinned mesh per LOD band. */
export function characterJson(
  parts: PartSpec[],
  bands: readonly LodBand[] = ['lod0', 'lod1', 'lod2'],
  defaultTriangles = 100,
  detailBands: readonly LodBand[] = [],
): GltfJson {
  const nodes: GltfNode[] = [];
  const meshes: NonNullable<GltfJson['meshes']> = [];
  const accessors: NonNullable<GltfJson['accessors']> = [];
  const add = (node: GltfNode) => nodes.push(node) - 1;
  const partIndices = parts.map((part) => {
    const child = (name: string, band: LodBand) => {
      accessors.push({ count: (part.triangles?.[band] ?? defaultTriangles) * 3 });
      const accessor = accessors.length - 1;
      meshes.push({
        primitives: [
          { attributes: { POSITION: accessor, JOINTS_0: accessor, WEIGHTS_0: accessor } },
        ],
      });
      return add({ name, mesh: meshes.length - 1, skin: 0 });
    };
    const children = bands.map((band) => child(lodNodeName(part.node, band), band));
    for (const band of detailBands) {
      for (const detail of part.details ?? []) {
        children.push(child(`${part.node}__${detail}_${band}`, band));
      }
    }
    return add({ name: part.node, children });
  });
  const partsIndex = add({ name: 'Parts', children: partIndices });
  return { scenes: [{ nodes: [partsIndex] }], nodes, meshes, accessors };
}
