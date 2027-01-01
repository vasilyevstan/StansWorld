import { type GltfJson, findNodes, nodesOf } from '../gltfJson';
import { type LodBand, lodNodeName } from '../lod';

/** The catalog's body regions in primitive order (`packages/characters/catalog.json` `regions`). */
export const BODY_REGIONS = ['head', 'torso', 'arms', 'hands', 'hips', 'legs', 'feet'] as const;

interface Bounded {
  min?: number[];
  max?: number[];
}

/** The min and max of a primitive's POSITION accessor, which survive quantisation and compression. */
export function positionBounds(
  json: GltfJson,
  attributes: Record<string, number>,
): { min: number[]; max: number[] } | null {
  const accessor = json.accessors?.[attributes.POSITION] as Bounded | undefined;
  return accessor?.min && accessor.max ? { min: accessor.min, max: accessor.max } : null;
}

/**
 * Each band of the body mesh has one primitive per catalog region, in catalog order, none empty,
 * all on the one atlas material. The clothing hides a region by covering it; the primitive stays so
 * the runtime can drop it. Order is checked by the height of each primitive's centre, which falls
 * from head to feet (the bounds survive quantisation, which keeps one scale for the whole scene).
 */
export function checkBodyRegions(
  json: GltfJson,
  bands: readonly LodBand[],
  body = 'body',
): string[] {
  const findings: string[] = [];
  for (const band of bands) {
    const name = lodNodeName(body, band);
    const [index] = findNodes(json, name);
    const mesh = index === undefined ? undefined : nodesOf(json)[index].mesh;
    if (mesh === undefined) continue; // G3 reports a missing or empty node
    const primitives = json.meshes?.[mesh]?.primitives ?? [];
    if (primitives.length !== BODY_REGIONS.length) {
      findings.push(
        `"${name}" has ${primitives.length} primitives, expected ${BODY_REGIONS.length} (one per region: ${BODY_REGIONS.join(', ')})`,
      );
      continue;
    }
    const materials = new Set(primitives.map((primitive) => primitive.material));
    if (materials.size !== 1 || materials.has(undefined)) {
      findings.push(`"${name}" regions do not share one material`);
    }
    const centres: (number | null)[] = primitives.map((primitive, i) => {
      const source = primitive.indices ?? primitive.attributes.POSITION;
      if (!json.accessors?.[source] || json.accessors[source].count < 3) {
        findings.push(`"${name}" region "${BODY_REGIONS[i]}" is empty`);
        return null;
      }
      const bounds = positionBounds(json, primitive.attributes);
      const usable =
        bounds &&
        [0, 1, 2].every(
          (axis) =>
            Number.isFinite(bounds.min[axis]) &&
            Number.isFinite(bounds.max[axis]) &&
            bounds.max[axis] > bounds.min[axis],
        );
      if (!bounds || !usable) {
        findings.push(`"${name}" region "${BODY_REGIONS[i]}" has unusable position bounds`);
        return null;
      }
      return (bounds.min[1] + bounds.max[1]) / 2;
    });
    for (let i = 1; i < centres.length; i++) {
      const [upper, lower] = [centres[i - 1], centres[i]];
      if (upper !== null && lower !== null && !(upper > lower)) {
        findings.push(
          `"${name}" region "${BODY_REGIONS[i]}" is not below "${BODY_REGIONS[i - 1]}": the regions are out of catalog order`,
        );
      }
    }
  }
  return findings;
}
