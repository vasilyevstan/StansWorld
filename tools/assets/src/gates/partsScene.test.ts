import { describe, expect, it } from 'vitest';
import type { GltfJson, GltfNode } from '../gltfJson';
import { characterJson } from '../testing';
import { checkParts } from './parts';

const bands = ['lod0', 'lod1'] as const;
const config = {
  required: ['body', 'top_01_suit'],
  bands,
  detail: { top_01_suit: ['collar'] },
  detailBands: ['lod0'] as const,
};
const build = () =>
  characterJson([{ node: 'body' }, { node: 'top_01_suit', details: ['collar'] }], bands, 100, [
    'lod0',
  ]);
const find = (json: GltfJson, name: string) => json.nodes!.find((node) => node.name === name)!;
const indexOf = (json: GltfJson, name: string) => json.nodes!.indexOf(find(json, name));

describe('G3 scene graph', () => {
  it('passes the reference pack', () => {
    expect(checkParts(build(), config)).toEqual([]);
  });

  it('fails when Parts is detached from the active scene', () => {
    const json = build();
    json.scenes![0].nodes = [];
    expect(checkParts(json, config)).toEqual(['"Parts" is not reachable from the active scene']);
  });

  it('judges the active scene the file names, not the first one', () => {
    const json = build() as GltfJson & { scene?: number };
    json.scenes!.push({ nodes: [] });
    json.scene = 1;
    expect(checkParts(json, config)).toEqual(['"Parts" is not reachable from the active scene']);
  });

  it('fails a file with no scene at all', () => {
    const json = build();
    delete json.scenes;
    expect(checkParts(json, config)).toEqual(['"Parts" is not reachable from the active scene']);
  });

  it('fails meshes nested under a declared leaf (they would be drawn but not counted)', () => {
    const json = build();
    const collar = find(json, 'top_01_suit__collar_lod0');
    const added = [0, 1, 2].map((i) => {
      json.nodes!.push({ name: `extra_${i}`, mesh: collar.mesh, skin: 0 } as GltfNode);
      return json.nodes!.length - 1;
    });
    collar.children = added;
    expect(checkParts(json, config)).toEqual([
      '"top_01_suit__collar_lod0" has an undeclared child "extra_0"',
      '"top_01_suit__collar_lod0" has an undeclared child "extra_1"',
      '"top_01_suit__collar_lod0" has an undeclared child "extra_2"',
    ]);
  });

  it('fails a mesh on Parts alone', () => {
    const json = build();
    find(json, 'Parts').mesh = find(json, 'body_lod0').mesh;
    expect(checkParts(json, config)).toEqual([
      '"Parts" carries a mesh (it is drawn but not counted)',
    ]);
  });

  it('fails a mesh on one declared container alone', () => {
    const json = build();
    find(json, 'top_01_suit').mesh = find(json, 'body_lod0').mesh;
    expect(checkParts(json, config)).toEqual([
      '"top_01_suit" carries a mesh (it is drawn but not counted)',
    ]);
  });

  it('fails the same mesh on Parts and on a container (drawn, never counted)', () => {
    const json = build();
    const mesh = find(json, 'body_lod0').mesh;
    find(json, 'Parts').mesh = mesh;
    find(json, 'top_01_suit').mesh = mesh;
    expect(checkParts(json, config)).toEqual([
      '"Parts" carries a mesh (it is drawn but not counted)',
      '"top_01_suit" carries a mesh (it is drawn but not counted)',
    ]);
  });

  it('fails a mesh node that hangs in the scene outside Parts', () => {
    const json = build();
    json.nodes!.push({ name: 'stray', mesh: find(json, 'body_lod0').mesh, skin: 0 });
    json.scenes![0].nodes!.push(json.nodes!.length - 1);
    expect(checkParts(json, config)).toEqual(['mesh node "stray" is not a declared part leaf']);
  });

  it('does not count a mesh node that no scene draws', () => {
    const json = build();
    json.nodes!.push({ name: 'unused', mesh: find(json, 'body_lod0').mesh, skin: 0 });
    expect(checkParts(json, config)).toEqual([]);
  });

  it('reports a mesh inside an orphan once', () => {
    const json = characterJson(
      [{ node: 'body' }, { node: 'top_01_suit', details: ['collar'] }, { node: 'top_09_x' }],
      bands,
      100,
      ['lod0'],
    );
    expect(checkParts(json, config)).toEqual([
      'orphan node "top_09_x" under Parts is not in the catalog',
    ]);
    expect(indexOf(json, 'top_09_x')).toBeGreaterThan(0);
  });
});

describe('G3 details that can never show', () => {
  /** The collar's mesh draws with a material; the hair-card style cutout is the case that hid 60 details. */
  function withMaterial(material: Record<string, unknown>): GltfJson {
    const json = build();
    json.meshes![find(json, 'top_01_suit__collar_lod0').mesh!].primitives[0].material = 0;
    (json as { materials?: unknown[] }).materials = [{ name: 'cutout', ...material }];
    return json;
  }

  it('passes a cutout that can show', () => {
    expect(checkParts(withMaterial({ alphaMode: 'MASK', alphaCutoff: 0.5 }), config)).toEqual([]);
    expect(checkParts(withMaterial({ alphaMode: 'MASK' }), config)).toEqual([]);
    expect(checkParts(withMaterial({ alphaMode: 'BLEND' }), config)).toEqual([]);
  });

  it('fails an alpha cutoff above the largest alpha', () => {
    expect(checkParts(withMaterial({ alphaMode: 'MASK', alphaCutoff: 2 }), config)).toEqual([
      '"top_01_suit__collar_lod0" can never show (material "cutout": alphaCutoff 2 is above the largest alpha 1)',
    ]);
  });

  it('fails a cutoff that the base colour alpha can never pass', () => {
    const material = {
      alphaMode: 'MASK',
      alphaCutoff: 0.5,
      pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0.3] },
    };
    expect(checkParts(withMaterial(material), config)).toEqual([
      '"top_01_suit__collar_lod0" can never show (material "cutout": alphaCutoff 0.5 is above the largest alpha 0.3)',
    ]);
  });

  it('fails a blended or opaque material with zero alpha', () => {
    const material = {
      alphaMode: 'BLEND',
      pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0] },
    };
    expect(checkParts(withMaterial(material), config)).toEqual([
      '"top_01_suit__collar_lod0" can never show (material "cutout": the base colour alpha is 0)',
    ]);
  });

  it('judges a part mesh too, not only a detail', () => {
    const json = withMaterial({ alphaMode: 'MASK', alphaCutoff: 2 });
    json.meshes![find(json, 'body_lod1').mesh!].primitives[0].material = 0;
    expect(checkParts(json, config)).toEqual([
      '"body_lod1" can never show (material "cutout": alphaCutoff 2 is above the largest alpha 1)',
      '"top_01_suit__collar_lod0" can never show (material "cutout": alphaCutoff 2 is above the largest alpha 1)',
    ]);
  });
});
