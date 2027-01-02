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

  it('fails regions that name no material at all', () => {
    const json = bodyJson();
    for (const primitive of json.meshes![0].primitives) delete primitive.material;
    expect(checkBodyRegions(json, bands)).toEqual([
      '"body_lod0" regions do not share one material',
    ]);
  });

  it('calls a region of one or two indices empty', () => {
    const json = bodyJson();
    json.accessors![json.meshes![0].primitives[2].indices!].count = 1;
    json.accessors![json.meshes![1].primitives[4].indices!].count = 2;
    expect(checkBodyRegions(json, bands)).toEqual([
      '"body_lod0" region "arms" is empty',
      '"body_lod1" region "hips" is empty',
    ]);
  });

  it('fails a region whose position bounds are missing, so a swap cannot hide behind them', () => {
    const json = bodyJson();
    const [head, torso] = json.meshes![0].primitives;
    [json.meshes![0].primitives[0], json.meshes![0].primitives[1]] = [torso, head];
    for (const primitive of json.meshes![0].primitives.slice(0, 2)) {
      delete (json.accessors![primitive.attributes.POSITION] as { min?: number[] }).min;
    }
    expect(checkBodyRegions(json, bands)).toEqual([
      '"body_lod0" region "head" has unusable position bounds',
      '"body_lod0" region "torso" has unusable position bounds',
    ]);
  });

  it('fails a region with a zero, negative or non-finite extent', () => {
    const json = bodyJson();
    const at = (mesh: number, region: number) =>
      json.accessors![json.meshes![mesh].primitives[region].attributes.POSITION] as unknown as {
        min: number[];
        max: number[];
      };
    at(0, 3).max[1] = at(0, 3).min[1];
    [at(0, 4).min[1], at(0, 4).max[1]] = [at(0, 4).max[1], at(0, 4).min[1]];
    at(1, 0).min[0] = Number.NaN;
    expect(checkBodyRegions(json, bands)).toEqual([
      '"body_lod0" region "hands" has unusable position bounds',
      '"body_lod0" region "hips" has unusable position bounds',
      '"body_lod1" region "head" has unusable position bounds',
    ]);
  });
});
