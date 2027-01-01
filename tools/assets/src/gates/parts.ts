import {
  type GltfJson,
  childrenOf,
  findNodes,
  isIdentityTransform,
  nodeName,
  nodesOf,
  triangleCount,
} from '../gltfJson';
import { type LodBand, bandOfNode, lodNodeName } from '../lod';

export interface PartsConfig {
  /** Every node that must sit under `Parts`: the catalog nodes plus fixed ones such as the body. */
  required: string[];
  /** The LOD children every part must have (`<node>_<band>`). */
  bands: readonly LodBand[];
  /** Detail nodes per part (catalog `detail`; the body and the hair list theirs in the target). */
  detail?: Record<string, readonly string[]>;
  /** The bands that carry the detail nodes (`<node>__<detail>_<band>`); the lower bands bake them into the part mesh. */
  detailBands?: readonly LodBand[];
}

/** The detail child of a part: `<node>__<detail>_<band>`. */
export function detailNodeName(node: string, detail: string, band: LodBand): string {
  return `${node}__${detail}_${band}`;
}

/** The alpha a material can at most produce, and what makes a mesh on it impossible to see. */
function cannotShow(json: GltfJson, meshIndex: number | undefined): string | null {
  const primitives = meshIndex === undefined ? [] : (json.meshes?.[meshIndex]?.primitives ?? []);
  for (const primitive of primitives) {
    if (primitive.material === undefined) continue;
    const material = json.materials?.[primitive.material] as
      | {
          name?: string;
          alphaMode?: string;
          alphaCutoff?: number;
          pbrMetallicRoughness?: { baseColorFactor?: number[] };
        }
      | undefined;
    if (!material) continue;
    const alpha = material.pbrMetallicRoughness?.baseColorFactor?.[3] ?? 1;
    const label = `material "${material.name ?? `#${primitive.material}`}"`;
    if (!(alpha > 0)) return `${label}: the base colour alpha is ${alpha}`;
    const cutoff = material.alphaCutoff ?? 0.5;
    if (material.alphaMode === 'MASK' && cutoff > alpha) {
      return `${label}: alphaCutoff ${cutoff} is above the largest alpha ${alpha}`;
    }
  }
  return null;
}

/** The nodes the active scene draws, following children from its roots. */
function reachableNodes(json: GltfJson): Set<number> {
  const scenes = json.scenes as { nodes?: number[] }[] | undefined;
  const active = (json as { scene?: number }).scene ?? 0;
  const seen = new Set<number>();
  const pending = [...(scenes?.[active]?.nodes ?? [])];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    pending.push(...childrenOf(json, next));
  }
  return seen;
}

/**
 * G3: the catalog and the glTF agree. Every required node exists, nothing else hangs under
 * `Parts`, every LOD child holds triangles, names are unique (a Blender ".001" rename is a
 * duplicate), and skinned parts sit at the origin (glTF ignores, three.js applies, parent transforms).
 * `Parts` is drawn by the active scene and every mesh node it draws is a declared leaf, so the
 * triangle counts see all that is drawn; no declared leaf can be a detail that never shows.
 */
export function checkParts(json: GltfJson, config: PartsConfig): string[] {
  const findings: string[] = [];

  const counts = new Map<string, number>();
  for (const node of nodesOf(json)) {
    if (node.name) counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
  }
  for (const [name, count] of counts) {
    if (count > 1) findings.push(`node name "${name}" is used ${count} times`);
  }

  const partsNodes = findNodes(json, 'Parts');
  if (partsNodes.length !== 1) {
    findings.push(`expected one "Parts" node, found ${partsNodes.length}`);
    return findings;
  }
  const partsIndex = partsNodes[0];
  const drawn = reachableNodes(json);
  if (!drawn.has(partsIndex)) {
    findings.push('"Parts" is not reachable from the active scene');
    return findings;
  }
  if (!isIdentityTransform(nodesOf(json)[partsIndex])) {
    findings.push('"Parts" has a non-identity transform');
  }
  if (nodesOf(json)[partsIndex].mesh !== undefined) {
    findings.push('"Parts" carries a mesh (it is drawn but not counted)');
  }

  const required = new Set(config.required);
  const present = new Map(childrenOf(json, partsIndex).map((i) => [nodeName(json, i), i]));
  for (const name of config.required) {
    if (!present.has(name)) findings.push(`catalog node "${name}" is missing under Parts`);
  }
  for (const name of present.keys()) {
    if (!required.has(name))
      findings.push(`orphan node "${name}" under Parts is not in the catalog`);
  }

  for (const [name, index] of present) {
    if (!required.has(name)) continue;
    if (nodesOf(json)[index].mesh !== undefined) {
      findings.push(`"${name}" carries a mesh (it is drawn but not counted)`);
    }
    if (!isIdentityTransform(nodesOf(json)[index])) {
      findings.push(`"${name}" has a non-identity transform`);
    }
    const actual = new Map(childrenOf(json, index).map((i) => [nodeName(json, i), i]));
    const expected = new Set(config.bands.map((band) => lodNodeName(name, band)));
    for (const detail of config.detail?.[name] ?? []) {
      for (const band of config.detailBands ?? []) expected.add(detailNodeName(name, detail, band));
    }
    for (const childName of expected) {
      if (!actual.has(childName)) findings.push(`"${name}" has no "${childName}"`);
    }
    for (const childName of actual.keys()) {
      if (!expected.has(childName)) findings.push(`unexpected node "${childName}" under "${name}"`);
    }
    for (const [childName, childIndex] of actual) {
      if (!expected.has(childName)) continue;
      const child = nodesOf(json)[childIndex];
      for (const nested of childrenOf(json, childIndex)) {
        findings.push(`"${childName}" has an undeclared child "${nodeName(json, nested)}"`);
      }
      if (child.mesh === undefined || triangleCount(json, child.mesh) === 0) {
        findings.push(`"${childName}" is empty (no triangles)`);
      }
      const hidden = cannotShow(json, child.mesh);
      if (hidden) findings.push(`"${childName}" can never show (${hidden})`);
      if (child.scale?.some((component) => component === 0)) {
        findings.push(`"${childName}" is hidden (zero scale)`);
      } else if (!isIdentityTransform(child)) {
        findings.push(`"${childName}" has a non-identity transform`);
      }
      const band = bandOfNode(childName);
      const main = band ? actual.get(lodNodeName(name, band)) : undefined;
      if (band && main !== undefined && childName.startsWith(`${name}__`)) {
        if (child.skin !== nodesOf(json)[main].skin) {
          findings.push(
            `"${childName}" is not skinned on the same skin as "${lodNodeName(name, band)}"`,
          );
        }
      }
    }
  }
  const underParts = new Set<number>([partsIndex]);
  for (const index of underParts) childrenOf(json, index).forEach((c) => underParts.add(c));
  for (const index of [...drawn].sort((a, b) => a - b)) {
    if (!underParts.has(index) && nodesOf(json)[index].mesh !== undefined) {
      findings.push(`mesh node "${nodeName(json, index)}" is not a declared part leaf`);
    }
  }
  return findings;
}
