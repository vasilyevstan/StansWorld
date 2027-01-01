import { describe, expect, it } from 'vitest';
import type { GltfJson } from '../gltfJson';
import { BODY_REGIONS, checkBodyRegions } from './bodyRegions';

/** A pack whose body has one primitive per region, centred lower the further down the catalog list. */
export function bodyJson(bands = ['lod0', 'lod1']): GltfJson {
  const accessors: NonNullable<GltfJson['accessors']> = [];
  const meshes: NonNullable<GltfJson['meshes']> = [];
  const nodes = bands.map((band, i) => {
    meshes.push({
      primitives: BODY_REGIONS.map((_, r) => {
        accessors.push({
          count: 30,
          min: [-1, 1000 - r * 100 - 50, 0],
          max: [1, 1000 - r * 100 + 50, 1],
        } as never);
        accessors.push({ count: 30 });
        return {
          attributes: { POSITION: accessors.length - 2 },
          indices: accessors.length - 1,
          material: 0,
        };
      }),
    });
    return { name: `body_${band}`, mesh: i, skin: 0 };
  });
  return { nodes, meshes, accessors };
}

describe('body region partition', () => {
  const bands = ['lod0', 'lod1'] as const;
  it('passes seven primitives in catalog order on one material', () => {
    expect(checkBodyRegions(bodyJson(), bands)).toEqual([]);
  });

  it('fails when head and torso are merged', () => {
    const json = bodyJson();
    json.meshes![0].primitives.splice(0, 2, json.meshes![0].primitives[0]);
    expect(checkBodyRegions(json, bands)).toEqual([
      '"body_lod0" has 6 primitives, expected 7 (one per region: head, torso, arms, hands, hips, legs, feet)',
    ]);
  });

  it('fails an eighth primitive and two regions centred at the same height', () => {
    const json = bodyJson();
    json.meshes![0].primitives.push(json.meshes![0].primitives[6]);
    expect(checkBodyRegions(json, bands)).toEqual([
      '"body_lod0" has 8 primitives, expected 7 (one per region: head, torso, arms, hands, hips, legs, feet)',
    ]);
    const level = bodyJson();
    level.meshes![1].primitives[1] = level.meshes![1].primitives[0];
    expect(checkBodyRegions(level, bands)).toEqual([
      '"body_lod1" region "torso" is not below "head": the regions are out of catalog order',
    ]);
  });

  it('fails when two regions swap places', () => {
    const json = bodyJson();
    const [a, b] = json.meshes![1].primitives;
    json.meshes![1].primitives[0] = b;
    json.meshes![1].primitives[1] = a;
    expect(checkBodyRegions(json, bands)).toEqual([
      '"body_lod1" region "torso" is not below "head": the regions are out of catalog order',
    ]);
  });

  it('fails an empty region and a region on a second material', () => {
    const json = bodyJson();
    json.accessors![json.meshes![0].primitives[3].indices!].count = 0;
    json.meshes![1].primitives[5].material = 1;
    expect(checkBodyRegions(json, bands)).toEqual([
      '"body_lod0" region "hands" is empty',
      '"body_lod1" regions do not share one material',
    ]);
  });
});
