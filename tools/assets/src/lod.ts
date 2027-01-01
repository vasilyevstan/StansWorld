export const LOD_BANDS = ['lodH', 'lod0', 'lod1', 'lod2'] as const;
export type LodBand = (typeof LOD_BANDS)[number];

// Plan §10: hero (creator and wardrobe) 40K, LOD0 12K, LOD1 4K, LOD2 1K triangles per character.
export const TRIANGLE_BUDGET: Record<LodBand, number> = {
  lodH: 40_000,
  lod0: 12_000,
  lod1: 4_000,
  lod2: 1_000,
};

/** The LOD child of a catalog node is named `<node>_<band>`. */
export function bandOfNode(name: string): LodBand | null {
  const match = /_(lodH|lod0|lod1|lod2)$/.exec(name);
  return match ? (match[1] as LodBand) : null;
}

export function lodNodeName(node: string, band: LodBand): string {
  return `${node}_${band}`;
}
