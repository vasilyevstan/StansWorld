import { describe, expect, it } from 'vitest';
import catalog from '../../../../packages/characters/catalog.json';
import { type CatalogShape, presetNodes } from '../catalog';
import { characterJson } from '../testing';
import { judgeTriangles, measureTriangles } from './triangles';

const shape = catalog as CatalogShape;
const bands = ['lod0', 'lod1', 'lod2'] as const;

describe('preset composition', () => {
  it('lists the Small Cosmonaut nodes: suit, boots, dome, backpack and the full short haircut', () => {
    expect(presetNodes(shape, 1)).toEqual([
      'top_01_cosmonaut_suit',
      'bottom_01_cosmonaut_suit',
      'shoes_01_cosmonaut_boots',
      'headwear_01_cosmonaut_dome',
      'back_01_cosmonaut_backpack',
      'hair_03_short',
    ]);
  });

  it('follows the headwear: a cropped helmet takes the cropped haircut, a hidden mode none', () => {
    const helmet = structuredClone(shape);
    helmet.archetypes[0].preset.headwear = 2;
    expect(presetNodes(helmet, 1)).toContain('hair_03_short_cropped');
    helmet.items.headwear[1].hairMode = 'hidden';
    expect(presetNodes(helmet, 1).some((node) => node.startsWith('hair_'))).toBe(false);
  });

  it('refuses a cropped helmet with a haircut that has no cropped node', () => {
    const helmet = structuredClone(shape);
    helmet.archetypes[0].preset.headwear = 2;
    helmet.archetypes[0].preset.haircut = 12;
    expect(() => presetNodes(helmet, 1)).toThrow('haircut 12 has no cropped node');
  });
});

describe('G2 triangle bands', () => {
  const composition = ['body', ...presetNodes(shape, 1)];
  const build = (lod0Body: number) =>
    characterJson(
      composition.map((node) => ({
        node,
        triangles: { lod0: node === 'body' ? lod0Body : 1_500, lod1: 500, lod2: 120 },
      })),
    );

  it('sums the worn nodes per band and accepts exactly the budget', () => {
    expect(measureTriangles(build(1_500), composition, bands)).toEqual({
      lod0: 10_500,
      lod1: 3_500,
      lod2: 840,
    });
    const atBudget = measureTriangles(build(3_000), composition, bands);
    expect(atBudget.lod0).toBe(12_000);
    expect(judgeTriangles(atBudget, bands)).toEqual([]);
  });

  it('fails one triangle over the budget', () => {
    const over = measureTriangles(build(3_001), composition, bands);
    expect(judgeTriangles(over, bands)).toEqual([
      'lod0: 12001 triangles exceed the budget of 12000',
    ]);
  });

  it('fails a band with no geometry and ignores nodes the character does not wear', () => {
    expect(judgeTriangles({ lod0: 100, lod1: 0, lod2: 100 }, bands)).toEqual([
      'lod1: no triangles measured',
    ]);
    const counts = measureTriangles(build(1_500), ['body'], bands);
    expect(counts).toEqual({ lod0: 1_500, lod1: 500, lod2: 120 });
  });

  it('adds the detail nodes of a part to its band', () => {
    const json = characterJson(
      [{ node: 'body', details: ['eyes', 'lips'] }],
      ['lod0', 'lod1', 'lod2'],
      100,
      ['lod0'],
    );
    expect(measureTriangles(json, ['body'], bands)).toEqual({ lod0: 300, lod1: 100, lod2: 100 });
  });
});
