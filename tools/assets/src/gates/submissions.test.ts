import { describe, expect, it } from 'vitest';
import type { GltfJson } from '../gltfJson';
import { checkSubmissionClasses } from './submissions';

const composition = ['body', 'hair_03_short'];

/** A pack with an opaque atlas, an alpha-tested hair and a glass material, each drawn in lodH. */
function pack(): GltfJson {
  const material = (image: number, alphaMode?: string) => ({
    pbrMetallicRoughness: { baseColorTexture: { index: image } },
    ...(alphaMode ? { alphaMode } : {}),
  });
  return {
    nodes: [
      { name: 'Parts', children: [1, 3] },
      { name: 'body', children: [2] },
      { name: 'body_lodH', mesh: 0 },
      { name: 'hair_03_short', children: [4, 5] },
      { name: 'hair_03_short_lodH', mesh: 1 },
      { name: 'hair_03_short__cards_lodH', mesh: 2 },
    ],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 }, material: 0 }] },
      { primitives: [{ attributes: { POSITION: 0 }, material: 1 }] },
      { primitives: [{ attributes: { POSITION: 0 }, material: 2 }] },
    ],
    materials: [material(0), material(1, 'MASK'), material(2, 'BLEND')] as never,
    textures: [0, 1, 2, 3].map((source) => ({ source })),
  };
}

describe('static submission classes', () => {
  it('passes one opaque atlas, one alpha-tested and one glass material', () => {
    expect(checkSubmissionClasses(pack(), composition, ['lodH'])).toEqual([]);
  });

  it('ignores the detail nodes of another band', () => {
    const json = pack();
    json.nodes!.push({ name: 'hair_03_short__flyaways_lod0', mesh: 3 });
    json.nodes![3].children!.push(6);
    json.meshes!.push({ primitives: [{ attributes: { POSITION: 0 }, material: 3 }] });
    json.materials!.push({ alphaMode: 'MASK' } as never);
    expect(checkSubmissionClasses(json, composition, ['lodH'])).toEqual([]);
  });

  it('fails a fourth material', () => {
    const json = pack();
    json.materials!.push(json.materials![1]);
    json.meshes![1].primitives.push({ attributes: { POSITION: 0 }, material: 3 });
    expect(checkSubmissionClasses(json, composition, ['lodH'])).toEqual([
      'lodH: 2 alpha-tested materials in the composition, expected 1',
    ]);
  });

  it('fails a second atlas page', () => {
    const json = pack();
    json.materials!.push({ pbrMetallicRoughness: { baseColorTexture: { index: 3 } } });
    json.meshes![0].primitives.push({ attributes: { POSITION: 0 }, material: 3 });
    expect(checkSubmissionClasses(json, composition, ['lodH'])).toEqual([
      'lodH: 2 opaque atlas materials in the composition, expected 1',
      'lodH: the opaque class uses 2 atlas pages, expected 1',
    ]);
  });

  it('fails a band that lacks a class', () => {
    const json = pack();
    json.meshes![2].primitives = [];
    expect(checkSubmissionClasses(json, composition, ['lodH'])).toEqual([
      'lodH: 0 glass materials in the composition, expected 1',
    ]);
  });
});
