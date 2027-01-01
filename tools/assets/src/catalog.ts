/** The part of `packages/characters/catalog.json` the asset gates need. */
export interface CatalogShape {
  items: Record<string, { id: number; node: string; hairMode?: string; detail?: string[] }[]>;
  haircuts: { id: number; nodes: { full: string; cropped?: string } }[];
  archetypes: { id: number; preset: Record<string, unknown> & { haircut: number } }[];
}

/** Every glTF node the catalog promises, each once. */
export function catalogNodes(catalog: CatalogShape): string[] {
  const nodes = new Set<string>();
  for (const items of Object.values(catalog.items)) for (const item of items) nodes.add(item.node);
  for (const haircut of catalog.haircuts) {
    nodes.add(haircut.nodes.full);
    if (haircut.nodes.cropped) nodes.add(haircut.nodes.cropped);
  }
  return [...nodes].sort();
}

/** The catalog nodes a character wears in an archetype's preset (hair follows the headwear). */
export function presetNodes(catalog: CatalogShape, archetypeId: number): string[] {
  const archetype = catalog.archetypes.find((entry) => entry.id === archetypeId);
  if (!archetype) throw new Error(`catalog has no archetype ${archetypeId}`);
  const nodes: string[] = [];
  let hairMode = 'full';
  for (const [slot, items] of Object.entries(catalog.items)) {
    const id = archetype.preset[slot];
    if (typeof id !== 'number' || id === 0) continue;
    const item = items.find((entry) => entry.id === id);
    if (!item) throw new Error(`archetype ${archetypeId}: no ${slot} item ${id}`);
    nodes.push(item.node);
    if (slot === 'headwear') hairMode = item.hairMode ?? 'full';
  }
  const haircut = catalog.haircuts.find((entry) => entry.id === archetype.preset.haircut);
  if (haircut && hairMode !== 'hidden') {
    const node = hairMode === 'cropped' ? haircut.nodes.cropped : haircut.nodes.full;
    if (!node) throw new Error(`haircut ${haircut.id} has no ${hairMode} node`);
    nodes.push(node);
  }
  return nodes;
}
