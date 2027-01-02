import { type GltfJson, childrenOf, findNodes, nodesOf } from '../gltfJson';
import { type LodBand, lodNodeName } from '../lod';

/** The material classes a band of a composition may hold: one of each at most, and the opaque one on one atlas page. */
const CLASSES = ['OPAQUE', 'MASK', 'BLEND'] as const;
const CLASS_NAME = { OPAQUE: 'opaque atlas', MASK: 'alpha-tested', BLEND: 'glass' } as const;
const ROLE_MODE = { atlas: 'OPAQUE', hair: 'MASK', glass: 'BLEND' } as const;

/** The nodes that draw a part in a band: its LOD child and its `<node>__<detail>_<band>` children. */
function partMeshes(json: GltfJson, part: string, band: LodBand): number[] {
  const [index] = findNodes(json, part);
  if (index === undefined) return [];
  const main = lodNodeName(part, band);
  return childrenOf(json, index)
    .filter((child) => {
      const name = nodesOf(json)[child].name ?? '';
      return name === main || (name.startsWith(`${part}__`) && name.endsWith(`_${band}`));
    })
    .flatMap((child) => nodesOf(json)[child].mesh ?? []);
}

export interface MaterialRoles {
  atlas: string;
  hair: string;
  glass: string;
}

/**
 * Static side of the 3-submission budget: per band, the materials of the whole composition are
 * exactly one opaque, one alpha-tested and one glass material, and the opaque class draws from one
 * atlas page (one base-colour image). Merging the visible parts per class is the client's job.
 * With `roles`, the composition holds exactly those three named materials, each in its own mode
 * (atlas OPAQUE, hair MASK, glass BLEND); a fourth material of any mode, or swapped roles, fails.
 */
export function checkSubmissionClasses(
  json: GltfJson,
  composition: readonly string[],
  bands: readonly LodBand[],
  roles?: MaterialRoles,
): string[] {
  const findings: string[] = [];
  const materials = json.materials ?? [];
  const textures = json.textures ?? [];
  const pageOf = (material: number) => {
    const index = materials[material]?.pbrMetallicRoughness?.baseColorTexture?.index;
    const texture = index === undefined ? undefined : textures[index];
    return String(texture?.extensions?.KHR_texture_basisu?.source ?? texture?.source ?? 'none');
  };
  for (const band of bands) {
    const used = new Set<number>();
    for (const part of composition) {
      for (const mesh of partMeshes(json, part, band)) {
        for (const primitive of json.meshes?.[mesh]?.primitives ?? []) {
          if (primitive.material === undefined) {
            findings.push(`${band}: a primitive of "${part}" has no material`);
          } else used.add(primitive.material);
        }
      }
    }
    const classes = new Map<string, number[]>(CLASSES.map((c) => [c, []]));
    for (const material of used) {
      const record = materials[material] as { alphaMode?: string; name?: string } | undefined;
      const mode = record?.alphaMode ?? 'OPAQUE';
      if (!(CLASSES as readonly string[]).includes(mode)) {
        findings.push(`${band}: material #${material} has the unknown alpha mode "${mode}"`);
      }
      if (roles) {
        const role = (Object.keys(ROLE_MODE) as (keyof MaterialRoles)[]).find(
          (key) => roles[key] === record?.name,
        );
        if (!role) {
          findings.push(
            `${band}: material "${record?.name ?? `#${material}`}" is not one of the atlas, hair and glass materials`,
          );
        } else if (mode !== ROLE_MODE[role]) {
          findings.push(
            `${band}: material "${record?.name}" is ${mode}, expected ${ROLE_MODE[role]}`,
          );
        }
      }
      (classes.get(mode) ?? classes.set(mode, []).get(mode)!).push(material);
    }
    for (const [mode, list] of classes) {
      const label = CLASS_NAME[mode as keyof typeof CLASS_NAME] ?? `${mode}`;
      if (list.length !== 1) {
        findings.push(`${band}: ${list.length} ${label} materials in the composition, expected 1`);
      }
    }
    const pages = new Set((classes.get('OPAQUE') ?? []).map(pageOf));
    if (pages.size > 1) {
      findings.push(`${band}: the opaque class uses ${pages.size} atlas pages, expected 1`);
    }
  }
  return findings;
}
