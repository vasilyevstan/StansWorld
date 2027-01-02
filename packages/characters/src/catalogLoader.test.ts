import { describe, expect, it } from 'vitest';
import { CatalogError, SLOT_NAMES, loadCatalog } from './index';
import raw from '../catalog.json';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = any;

const clone = () => structuredClone(raw) as Raw;

const message = (edit: (c: Raw) => void) => {
  const c = clone();
  edit(c);
  try {
    loadCatalog(c);
  } catch (error) {
    expect(error).toBeInstanceOf(CatalogError);
    return (error as CatalogError).message;
  }
  return 'no error';
};

describe('loadCatalog', () => {
  it('loads the bundled catalog, typed, and returns the same object each time', () => {
    const catalog = loadCatalog();
    expect(loadCatalog()).toBe(catalog);
    expect(catalog.slots.map((s) => s.name)).toEqual([...SLOT_NAMES]);
    expect(catalog.items.headwear[1]).toMatchObject({ hairMode: 'cropped', sleepBand: true });
    expect(catalog.haircuts.find((h) => h.id === 12)?.nodes.cropped).toBeUndefined();
    expect(catalog.archetypes[0].preset.colourways.shoes).toBe(18);
  });

  it('names the exact path of each structural problem', () => {
    expect(loadCatalog(clone())).toBeDefined();
    expect(message((c) => (c.version = 2))).toMatch(/^catalog\.version:/);
    expect(message((c) => delete c.skins)).toMatch(/^catalog\.skins: must be an array/);
    expect(message((c) => (c.skins[1].id = 1))).toMatch(
      /^catalog\.skins\[1\]\.id: 1 is not greater/,
    );
    expect(message((c) => (c.skins[0].id = 256))).toMatch(/^catalog\.skins\[0\]\.id:/);
    expect(message((c) => (c.skins[0].rgb = 'red'))).toMatch(/^catalog\.skins\[0\]\.rgb:/);
    expect(message((c) => (c.slots[0].name = 'bottom'))).toMatch(/^catalog\.slots\[0\]\.name:/);
    expect(message((c) => (c.items.top[0].node = 'top_02_x'))).toMatch(
      /^catalog\.items\.top\[0\]\.node: .*top_01_<name>/,
    );
    expect(message((c) => (c.items.top[0].hides = ['wing']))).toMatch(
      /^catalog\.items\.top\[0\]\.hides\[0\]:/,
    );
    expect(message((c) => (c.items.top[0].layer = 4))).toMatch(/^catalog\.items\.top\[0\]\.layer:/);
    expect(message((c) => delete c.items.headwear[0].hairMode)).toMatch(
      /^catalog\.items\.headwear\[0\]\.hairMode:/,
    );
    expect(message((c) => (c.items.top[0].hairMode = 'full'))).toMatch(/only valid on headwear/);
    expect(message((c) => (c.slots[0].optional = true))).toMatch(/^catalog\.slots\[0\]\.optional:/);
    expect(message((c) => (c.slots[1].optional = true))).toMatch(/^catalog\.slots\[1\]\.optional:/);
    expect(message((c) => (c.slots[4].optional = false))).toMatch(
      /^catalog\.slots\[4\]\.optional:/,
    );
    expect(message((c) => (c.archetypes[0].id = 2))).toMatch(/must include archetype 1/);
    expect(message((c) => (c.items.shoes[0].unsupportedHaircuts = [12]))).toMatch(
      /^catalog\.items\.shoes\[0\]\.unsupportedHaircuts: is only valid on headwear/,
    );
    expect(message((c) => (c.items.headwear[0].unsupportedHaircuts = [2]))).toMatch(
      /unsupportedHaircuts\[0\]/,
    );
    expect(message((c) => (c.items.headwear[1].intersections[0].with = 'haircut:9'))).toMatch(
      /intersections\[0\]\.with/,
    );
    expect(message((c) => (c.haircuts[1].nodes.cropped = 'hair_03_short'))).toMatch(/used twice/);
    expect(message((c) => (c.items.extra = []))).toMatch(/^catalog\.items\.extra: is not a slot/);
  });

  it('reads the optional detail node names of an item and rejects bad ones', () => {
    const top = loadCatalog().items.top[0];
    expect(top.detail).toContain('collar');
    expect(message((c) => (c.items.top[0].detail = 'collar'))).toMatch(
      /^catalog\.items\.top\[0\]\.detail: must be an array/,
    );
    expect(message((c) => (c.items.top[0].detail = ['Collar']))).toMatch(
      /^catalog\.items\.top\[0\]\.detail\[0\]:/,
    );
    expect(message((c) => (c.items.top[0].detail = ['a__b']))).toMatch(/detail\[0\]/);
    expect(message((c) => (c.items.top[0].detail = ['belt', 'belt']))).toMatch(/duplicate/);
  });

  it('checks that presets are valid appearances', () => {
    expect(message((c) => (c.archetypes[0].preset.skin = 99))).toMatch(
      /\.preset: is not a valid male appearance: skin/,
    );
    expect(message((c) => (c.archetypes[0].preset.top = 0))).toMatch(/: slot/);
    expect(message((c) => (c.archetypes[0].preset.colourways.top = 0))).toMatch(/: colourway/);
    expect(
      message((c) => {
        c.archetypes[0].preset.headwear = 2;
        c.archetypes[0].preset.haircut = 12;
      }),
    ).toMatch(/: hair_mode/);
  });
});
