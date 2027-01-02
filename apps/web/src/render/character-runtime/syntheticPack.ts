import type { PlanInput } from './plan';

// A small synthetic pack for the pure tests: two parts, four bands, one skin per band, and a
// breakable piece for each typed error. Nodes are indexed by their position in `nodes`.
export interface SyntheticOptions {
  dropNode?: string;
  skinOf?: Record<string, number>;
  clips?: { name: string; channels: number }[];
  alphaModes?: Record<string, string | undefined>;
  tinted?: Record<string, boolean>;
}

const BAND_NAMES = ['lodH', 'lod0', 'lod1', 'lod2'] as const;
const PART_NAMES = ['body', 'cap'] as const;

export function syntheticPack(options: SyntheticOptions = {}): PlanInput {
  const nodes: NonNullable<PlanInput['nodes']> = [];
  const meshes: NonNullable<PlanInput['meshes']> = [];
  const partGroups: number[] = [];
  const joints = [
    ['root', 'spine', 'head', 'hand'],
    ['root', 'spine', 'head', 'hand'],
    ['root', 'spine', 'head'],
    ['root', 'spine'],
  ];
  const jointNodes = new Map<string, number>();
  for (const name of new Set(joints.flat())) {
    jointNodes.set(name, nodes.length);
    nodes.push({ name });
  }
  const skins = joints.map((names) => ({ joints: names.map((n) => jointNodes.get(n) as number) }));
  for (const part of PART_NAMES) {
    const children: number[] = [];
    BAND_NAMES.forEach((band, bandIndex) => {
      const name = `${part}_${band}`;
      if (name === options.dropNode) return;
      meshes.push({ primitives: [{ material: part === 'body' ? 0 : 1 }] });
      children.push(nodes.length);
      nodes.push({ name, mesh: meshes.length - 1, skin: options.skinOf?.[name] ?? bandIndex });
    });
    partGroups.push(nodes.length);
    nodes.push({ name: part, children });
  }
  nodes.push({ name: 'Parts', children: partGroups });
  const tintExtension = { STANSWORLD_tint_mask: { tintMaskTexture: { index: 0 } } };
  const material = (name: string) => {
    const alphaMode = name in (options.alphaModes ?? {}) ? options.alphaModes?.[name] : undefined;
    const tinted = options.tinted?.[name] ?? true;
    return {
      name,
      ...(alphaMode ? { alphaMode } : {}),
      ...(tinted ? { extensions: tintExtension } : {}),
    };
  };
  return {
    nodes,
    meshes,
    skins,
    textures: [{}],
    materials: [material('mat_a'), material('mat_b')],
    animations: (options.clips ?? [{ name: 'idle', channels: 1 }]).map((clip) => ({
      name: clip.name,
      channels: Array.from({ length: clip.channels }, () => ({
        target: { node: 0, path: 'rotation' },
      })),
    })),
  };
}
