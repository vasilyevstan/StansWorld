import { type GltfJson, findNodes, nodesOf, triangleCount } from '../gltfJson';

/**
 * Ceiling on the lod0 main hair mesh (cap and locks). The 7fbb69c lower lock rows (elevation -11 and
 * -36 degrees) made it 820 triangles and hung as dark shards below the cap; the fixed mesh is 652.
 * A pack cannot carry the stand-off itself (positions are quantised and the cap is not marked), so
 * this only stops the rows from coming back; the stand-off gate is lib/lock_gate.py in Blender.
 */
export const LOD0_HAIR_MAX_TRIANGLES = 740;

export function checkHairLocks(json: GltfJson): string[] {
  const [index] = findNodes(json, 'hair_03_short_lod0');
  const mesh = index === undefined ? undefined : nodesOf(json)[index].mesh;
  if (mesh === undefined) return [];
  const triangles = triangleCount(json, mesh);
  return triangles > LOD0_HAIR_MAX_TRIANGLES
    ? [
        `lod0: the main hair mesh has ${triangles} triangles, over the ${LOD0_HAIR_MAX_TRIANGLES} the lock rows allow (the 7fbb69c lower lock rows made 820)`,
      ]
    : [];
}
