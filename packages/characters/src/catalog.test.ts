import { describe, expect, it } from 'vitest';
import catalog from '../catalog.json';

interface Entry {
  id: number;
  node?: string;
  nodes?: { full: string; cropped?: string };
  hides?: string[];
  layer?: number;
}

const slotNames = catalog.slots.map((slot) => slot.name);
const items = catalog.items as unknown as Record<string, Entry[]>;
const pad = (id: number) => String(id).padStart(2, '0');

describe('catalog.json', () => {
  it('uses unique ids from 1 to 255 in every table', () => {
    const tables: Record<string, Entry[]> = {
      skins: catalog.skins,
      hairColours: catalog.hairColours,
      colourways: catalog.colourways,
      archetypes: catalog.archetypes as unknown as Entry[],
      haircuts: catalog.haircuts,
      ...items,
    };
    for (const [name, rows] of Object.entries(tables)) {
      const ids = rows.map((row) => row.id);
      expect(new Set(ids).size, `${name} ids are unique`).toBe(ids.length);
      for (const id of ids) {
        expect(Number.isInteger(id) && id >= 1 && id <= 255, `${name} id ${id}`).toBe(true);
      }
    }
  });

  it('keeps the v1 palette sizes and declares every slot once', () => {
    expect(catalog.skins).toHaveLength(12);
    expect(catalog.hairColours).toHaveLength(16);
    expect(catalog.colourways).toHaveLength(24);
    expect(slotNames).toEqual([
      'top',
      'bottom',
      'outerwear',
      'shoes',
      'headwear',
      'back',
      'accessory',
    ]);
    expect(Object.keys(items).sort()).toEqual([...slotNames].sort());
  });

  it('names every glTF node <slot>_<id>_<name> and never repeats one', () => {
    const nodes: string[] = [];
    for (const haircut of catalog.haircuts) {
      for (const node of Object.values(haircut.nodes)) {
        expect(node).toMatch(new RegExp(`^hair_${pad(haircut.id)}_[a-z0-9_]+$`));
        nodes.push(node);
      }
      expect(haircut.nodes.full, `haircut ${haircut.id} has a full node`).toBeDefined();
    }
    for (const [slot, rows] of Object.entries(items)) {
      for (const row of rows) {
        expect(row.node).toMatch(new RegExp(`^${slot}_${pad(row.id)}_[a-z0-9_]+$`));
        nodes.push(row.node as string);
      }
    }
    expect(new Set(nodes).size).toBe(nodes.length);
  });

  it('lets archetype presets reference only declared entries, with 0 only in optional slots', () => {
    const has = (rows: Entry[], id: number) => rows.some((row) => row.id === id);
    for (const archetype of catalog.archetypes) {
      const { preset } = archetype;
      expect(
        catalog.skins.some((s) => s.id === preset.skin && s.family === archetype.skinFamily),
      ).toBe(true);
      expect(has(catalog.haircuts, preset.haircut)).toBe(true);
      expect(has(catalog.hairColours, preset.hairColour)).toBe(true);
      for (const slot of catalog.slots) {
        const id = preset[slot.name as keyof typeof preset] as number;
        const colourway = preset.colourways[slot.name as keyof typeof preset.colourways];
        if (id === 0) {
          expect(slot.optional, `${slot.name} may be empty`).toBe(true);
          expect(colourway, `${slot.name} colourway is 0 when empty`).toBe(0);
        } else {
          expect(has(items[slot.name], id), `${slot.name} ${id} exists`).toBe(true);
          expect(has(catalog.colourways, colourway), `${slot.name} colourway exists`).toBe(true);
        }
      }
    }
  });

  it('declares only known regions and layers 1 to 3', () => {
    for (const rows of Object.values(items)) {
      for (const row of rows) {
        for (const region of row.hides ?? []) expect(catalog.regions).toContain(region);
        expect([1, 2, 3]).toContain(row.layer);
      }
    }
  });
});
