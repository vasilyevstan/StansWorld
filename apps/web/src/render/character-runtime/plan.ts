import { CharacterRuntimeError } from './errors';

// The levels of detail a pack carries, most detailed first after the hero band.
export const BANDS = ['lodH', 'lod0', 'lod1', 'lod2'] as const;
export type Band = (typeof BANDS)[number];

export const CLASSES = ['opaque', 'cutout', 'glass'] as const;
export type MaterialClass = (typeof CLASSES)[number];

const TINT_EXTENSION = 'STANSWORLD_tint_mask';

// The part of the glTF JSON the plan reads, so it can be built from a synthetic pack as well.
export interface PlanInput {
  nodes?: { name?: string; mesh?: number; skin?: number; children?: number[] }[];
  meshes?: { primitives?: { material?: number }[] }[];
  skins?: { joints: number[] }[];
  materials?: { name?: string; alphaMode?: string; extensions?: Record<string, unknown> }[];
  animations?: { name?: string; channels?: unknown[] }[];
}

export interface PlannedMesh {
  part: string;
  node: string;
  class: MaterialClass;
  material: number;
}

export interface BandPlan {
  // Joint names of the band's skin.
  joints: string[];
  meshes: PlannedMesh[];
  // The classes present, in draw order.
  classes: MaterialClass[];
}

export interface PackPlan {
  parts: string[];
  bands: Record<Band, BandPlan>;
  clips: { name: string; tracks: number }[];
  // Names of the materials that carry the tint mask (glass does not).
  tinted: string[];
}

const ALPHA_CLASS: Record<string, MaterialClass> = {
  OPAQUE: 'opaque',
  MASK: 'cutout',
  BLEND: 'glass',
};

// What a pack must look like, read from its glTF JSON before anything is built: the parts under
// `Parts`, a node `<part>_<band>` for every part and band, one skin per band, clips with tracks, a
// known alpha mode, and the tint mask on every material that is not glass. A pack that breaks one
// of these fails here with a typed error that names the piece.
export function planPack(json: PlanInput): PackPlan {
  const nodes = json.nodes ?? [];
  const meshes = json.meshes ?? [];
  const skins = json.skins ?? [];
  const materials = json.materials ?? [];
  const nameOf = (i: number) => nodes[i]?.name ?? `node ${i}`;

  const partsNode = nodes.find((n) => n.name === 'Parts');
  if (!partsNode) throw new CharacterRuntimeError('bad-pack', 'the pack has no "Parts" node');
  const partNodes = partsNode.children ?? [];
  const parts = partNodes.map(nameOf);

  const classOf = (material: number, where: string): MaterialClass => {
    const mode = materials[material]?.alphaMode ?? 'OPAQUE';
    const cls = ALPHA_CLASS[mode];
    if (!cls)
      throw new CharacterRuntimeError(
        'unknown-alpha',
        `${where} uses material ${materials[material]?.name ?? material} with alpha mode ${mode}`,
      );
    return cls;
  };

  const bands = {} as Record<Band, BandPlan>;
  for (const band of BANDS) {
    const planned: PlannedMesh[] = [];
    let skin: number | undefined;
    let skinOwner = '';
    for (const partIndex of partNodes) {
      const part = nameOf(partIndex);
      const wanted = `${part}_${band}`;
      const childIndex = (nodes[partIndex].children ?? []).find((c) => nodes[c]?.name === wanted);
      if (childIndex === undefined)
        throw new CharacterRuntimeError('missing-band', `part ${part} has no node ${wanted}`);
      const node = nodes[childIndex];
      if (node.mesh === undefined || node.skin === undefined)
        throw new CharacterRuntimeError('bad-pack', `${wanted} is not a skinned mesh`);
      if (skin === undefined) {
        skin = node.skin;
        skinOwner = wanted;
      } else if (node.skin !== skin) {
        throw new CharacterRuntimeError(
          'skin-mismatch',
          `${wanted} wears skin ${node.skin} but ${skinOwner} wears skin ${skin}`,
        );
      }
      const material = meshes[node.mesh]?.primitives?.[0]?.material;
      if (material === undefined)
        throw new CharacterRuntimeError('bad-pack', `${wanted} has no material`);
      planned.push({ part, node: wanted, class: classOf(material, wanted), material });
    }
    const classes = CLASSES.filter((c) => planned.some((m) => m.class === c));
    bands[band] = {
      joints: (skins[skin ?? 0]?.joints ?? []).map(nameOf),
      meshes: planned,
      classes,
    };
  }

  const clips = (json.animations ?? []).map((a, i) => {
    const name = a.name ?? `clip${i}`;
    const tracks = a.channels?.length ?? 0;
    if (tracks === 0) throw new CharacterRuntimeError('empty-clip', `clip ${name} has no tracks`);
    return { name, tracks };
  });

  const tinted: string[] = [];
  materials.forEach((m, i) => {
    const name = m.name ?? `material ${i}`;
    if (classOf(i, 'the pack') === 'glass') return;
    if (!m.extensions || !(TINT_EXTENSION in m.extensions))
      throw new CharacterRuntimeError(
        'missing-tint-mask',
        `material ${name} has no ${TINT_EXTENSION}`,
      );
    tinted.push(name);
  });

  return { parts, bands, clips, tinted };
}
