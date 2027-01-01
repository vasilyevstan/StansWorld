import { describe, expect, it } from 'vitest';
import { type CatalogShape, catalogNodes, presetNodes } from './catalog';

const catalog: CatalogShape = {
  items: {
    top: [
      { id: 1, node: 'top_b' },
      { id: 2, node: 'top_a' },
      { id: 3, node: 'top_a' },
    ],
    headwear: [
      { id: 1, node: 'hat_full', hairMode: 'full' },
      { id: 2, node: 'hat_cropped', hairMode: 'cropped' },
      { id: 3, node: 'hat_hidden', hairMode: 'hidden' },
      { id: 4, node: 'hat_plain' },
    ],
  },
  haircuts: [
    { id: 1, nodes: { full: 'hair_long', cropped: 'hair_long_cropped' } },
    { id: 2, nodes: { full: 'hair_short' } },
  ],
  archetypes: [
    { id: 1, preset: { top: 1, headwear: 0, haircut: 1 } },
    { id: 2, preset: { top: 2, headwear: 2, haircut: 1 } },
    { id: 3, preset: { top: 2, headwear: 3, haircut: 1 } },
    { id: 4, preset: { top: 2, headwear: 4, haircut: 2 } },
    { id: 5, preset: { haircut: 0 } },
    { id: 6, preset: { top: 9, haircut: 1 } },
    { id: 7, preset: { top: 1, headwear: 2, haircut: 2 } },
  ],
};

describe('catalogNodes', () => {
  it('lists every node of the items and the haircuts once, in name order', () => {
    expect(catalogNodes(catalog)).toEqual([
      'hair_long',
      'hair_long_cropped',
      'hair_short',
      'hat_cropped',
      'hat_full',
      'hat_hidden',
      'hat_plain',
      'top_a',
      'top_b',
    ]);
  });
});

describe('presetNodes', () => {
  it('lists the items in slot order and the full haircut; an item id of 0 means nothing is worn', () => {
    expect(presetNodes(catalog, 1)).toEqual(['top_b', 'hair_long']);
  });

  it('takes the cropped haircut under a cropped headwear and none under a hidden one', () => {
    expect(presetNodes(catalog, 2)).toEqual(['top_a', 'hat_cropped', 'hair_long_cropped']);
    expect(presetNodes(catalog, 3)).toEqual(['top_a', 'hat_hidden']);
  });

  it('takes the full haircut under a headwear that does not say', () => {
    expect(presetNodes(catalog, 4)).toEqual(['top_a', 'hat_plain', 'hair_short']);
  });

  it('wears nothing for a preset without items and a haircut the catalog does not have', () => {
    expect(presetNodes(catalog, 5)).toEqual([]);
  });

  it('refuses an archetype that does not exist', () => {
    expect(() => presetNodes(catalog, 99)).toThrow('catalog has no archetype 99');
  });

  it('refuses a preset that names an item the catalog does not have', () => {
    expect(() => presetNodes(catalog, 6)).toThrow('archetype 6: no top item 9');
  });

  it('refuses a cropped headwear with a haircut that has no cropped node', () => {
    expect(() => presetNodes(catalog, 7)).toThrow('haircut 2 has no cropped node');
  });
});
