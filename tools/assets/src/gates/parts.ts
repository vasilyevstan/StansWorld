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

/**
 * G3: the catalog and the glTF agree. Every required node exists, nothing else hangs under
 * `Parts`, every LOD child holds triangles, names are unique (a Blender ".001" rename is a
 * duplicate), and skinned parts sit at the origin (glTF ignores, three.js applies, parent transforms).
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
  if (!isIdentityTransform(nodesOf(json)[partsIndex])) {
    findings.push('"Parts" has a non-identity transform');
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
      if (child.mesh === undefined || triangleCount(json, child.mesh) === 0) {
        findings.push(`"${childName}" is empty (no triangles)`);
      }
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
  return findings;
}
