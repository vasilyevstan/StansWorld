import {
  type GltfJson,
  childrenOf,
  findNodes,
  nodeName,
  nodesOf,
  triangleCount,
} from '../gltfJson';
import { type LodBand, TRIANGLE_BUDGET, lodNodeName } from '../lod';

export type TriangleCounts = Partial<Record<LodBand, number>>;

/** Triangles per LOD band of the nodes a character wears (the archetype preset plus the body). */
export function measureTriangles(
  json: GltfJson,
  composition: string[],
  bands: readonly LodBand[],
): TriangleCounts {
  const counts: TriangleCounts = {};
  for (const band of bands) {
    let total = 0;
    for (const node of composition) {
      const [index] = findNodes(json, lodNodeName(node, band));
      const mesh = index === undefined ? undefined : nodesOf(json)[index].mesh;
      if (mesh !== undefined) total += triangleCount(json, mesh);
      // Detail nodes (`<node>__<detail>_<band>`) are drawn with the part, so they count.
      const [part] = findNodes(json, node);
      for (const child of part === undefined ? [] : childrenOf(json, part)) {
        const name = nodeName(json, child);
        const detailMesh = nodesOf(json)[child].mesh;
        if (name.startsWith(`${node}__`) && name.endsWith(`_${band}`) && detailMesh !== undefined) {
          total += triangleCount(json, detailMesh);
        }
      }
    }
    counts[band] = total;
  }
  return counts;
}

/** G2: each band stays within its budget and is not empty. */
export function judgeTriangles(
  counts: TriangleCounts,
  bands: readonly LodBand[],
  budgets: Record<LodBand, number> = TRIANGLE_BUDGET,
): string[] {
  const findings: string[] = [];
  for (const band of bands) {
    const count = counts[band];
    if (!count) findings.push(`${band}: no triangles measured`);
    else if (count > budgets[band]) {
      findings.push(`${band}: ${count} triangles exceed the budget of ${budgets[band]}`);
    }
  }
  return findings;
}
