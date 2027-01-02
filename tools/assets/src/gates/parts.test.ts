import { describe, expect, it } from 'vitest';
import catalog from '../../../../packages/characters/catalog.json';
import { type CatalogShape, catalogNodes } from '../catalog';
import type { GltfJson } from '../gltfJson';
import { characterJson } from '../testing';
import { checkParts } from './parts';

const bands = ['lod0', 'lod1', 'lod2'] as const;
const required = ['body', ...catalogNodes(catalog as CatalogShape)];
const config = { required, bands };
const build = (nodes: string[] = required) => characterJson(nodes.map((node) => ({ node })));
const find = (json: GltfJson, name: string) => json.nodes!.find((node) => node.name === name)!;

describe('G3 catalog and node match', () => {
  it('passes a pack that holds exactly the catalog nodes, each with every LOD', () => {
    expect(required).toContain('hair_03_short_cropped');
    expect(checkParts(build(), config)).toEqual([]);
  });

  it('fails when a catalog node is missing', () => {
    const nodes = required.filter((node) => node !== 'top_01_cosmonaut_suit');
    expect(checkParts(build(nodes), config)).toEqual([
      'catalog node "top_01_cosmonaut_suit" is missing under Parts',
    ]);
  });

  it('fails on an orphan node that the catalog does not list', () => {
    expect(checkParts(build([...required, 'top_09_unlisted']), config)).toEqual([
      'orphan node "top_09_unlisted" under Parts is not in the catalog',
    ]);
  });

  it('fails when a LOD child is missing', () => {
    const json = build();
    const part = find(json, 'hair_03_short');
    part.children = part.children!.filter((i) => json.nodes![i].name !== 'hair_03_short_lod1');
    expect(checkParts(json, config)).toEqual(['"hair_03_short" has no "hair_03_short_lod1"']);
  });

  it('fails when a LOD child holds no triangles', () => {
    const json = characterJson(
      required.map((node) => ({
        node,
        triangles: node === 'bottom_01_cosmonaut_suit' ? { lod2: 0 } : {},
      })),
    );
    expect(checkParts(json, config)).toEqual([
      '"bottom_01_cosmonaut_suit_lod2" is empty (no triangles)',
    ]);
  });

  it('fails on a renamed duplicate such as a Blender ".001" clash', () => {
    const json = build();
    json.nodes!.push({ name: 'hair_03_short' });
    expect(checkParts(json, config)).toEqual(['node name "hair_03_short" is used 2 times']);
  });

  it('fails on a duplicate anywhere in the file, not only among the catalog nodes', () => {
    const json = build();
    json.nodes!.push({ name: 'body_lod0' }, { name: 'stray' }, { name: 'stray' });
    expect(checkParts(json, config)).toEqual([
      'node name "body_lod0" is used 2 times',
      'node name "stray" is used 2 times',
    ]);
  });

  it('fails on a hidden LOD child and on a moved catalog node', () => {
    const json = build();
    find(json, 'top_01_cosmonaut_suit_lod0').scale = [0, 0, 0];
    find(json, 'outerwear_01_long_coat').translation = [0, 1, 0];
    expect(checkParts(json, config)).toEqual([
      '"outerwear_01_long_coat" has a non-identity transform',
      '"top_01_cosmonaut_suit_lod0" is hidden (zero scale)',
    ]);
  });

  it('fails on a scaled LOD child and when there is no Parts node', () => {
    const json = build();
    find(json, 'shoes_01_cosmonaut_boots_lod1').scale = [2, 2, 2];
    expect(checkParts(json, config)).toEqual([
      '"shoes_01_cosmonaut_boots_lod1" has a non-identity transform',
    ]);
    find(json, 'Parts').name = 'Stuff';
    expect(checkParts(json, config)).toEqual(['expected one "Parts" node, found 0']);
  });

  it('fails when there are two Parts nodes', () => {
    const json = build();
    json.nodes!.push({ name: 'Parts' });
    expect(checkParts(json, config)).toEqual([
      'node name "Parts" is used 2 times',
      'expected one "Parts" node, found 2',
    ]);
  });

  it('fails when Parts itself is moved', () => {
    const json = build();
    find(json, 'Parts').translation = [0, 1, 0];
    expect(checkParts(json, config)).toEqual(['"Parts" has a non-identity transform']);
  });

  it('fails on a node under a part that is not one of its LOD children', () => {
    const json = build();
    json.nodes!.push({ name: 'body_lod3' });
    find(json, 'body').children!.push(json.nodes!.length - 1);
    expect(checkParts(json, config)).toEqual(['unexpected node "body_lod3" under "body"']);
  });

  it('calls a LOD child hidden when any axis of its scale is zero', () => {
    const json = build();
    find(json, 'top_01_cosmonaut_suit_lod1').scale = [1, 0, 1];
    expect(checkParts(json, config)).toEqual([
      '"top_01_cosmonaut_suit_lod1" is hidden (zero scale)',
    ]);
  });

  describe('detail nodes', () => {
    const detail = { top_01_cosmonaut_suit: ['collar', 'belt'] };
    const withDetail = { ...config, detail, detailBands: ['lod0'] as const };
    const buildDetail = () =>
      characterJson(
        required.map((node) => ({ node, details: detail[node as keyof typeof detail] })),
        bands,
        100,
        ['lod0'],
      );

    it('passes listed detail children and fails without the list (an unlisted child is an orphan)', () => {
      expect(checkParts(buildDetail(), withDetail)).toEqual([]);
      expect(checkParts(buildDetail(), config)).toEqual([
        'unexpected node "top_01_cosmonaut_suit__collar_lod0" under "top_01_cosmonaut_suit"',
        'unexpected node "top_01_cosmonaut_suit__belt_lod0" under "top_01_cosmonaut_suit"',
      ]);
    });

    it('fails on a missing, empty, wrongly suffixed or differently skinned detail', () => {
      const json = buildDetail();
      const part = find(json, 'top_01_cosmonaut_suit');
      part.children = part.children!.filter(
        (i) => json.nodes![i].name !== 'top_01_cosmonaut_suit__belt_lod0',
      );
      expect(checkParts(json, withDetail)).toEqual([
        '"top_01_cosmonaut_suit" has no "top_01_cosmonaut_suit__belt_lod0"',
      ]);
      const other = buildDetail();
      find(other, 'top_01_cosmonaut_suit__collar_lod0').skin = 1;
      find(other, 'top_01_cosmonaut_suit__belt_lod0').name = 'top_01_cosmonaut_suit__belt_lod1';
      expect(checkParts(other, withDetail)).toEqual([
        '"top_01_cosmonaut_suit" has no "top_01_cosmonaut_suit__belt_lod0"',
        'unexpected node "top_01_cosmonaut_suit__belt_lod1" under "top_01_cosmonaut_suit"',
        '"top_01_cosmonaut_suit__collar_lod0" is not skinned on the same skin as "top_01_cosmonaut_suit_lod0"',
      ]);
      const empty = buildDetail();
      find(empty, 'top_01_cosmonaut_suit__collar_lod0').mesh = undefined;
      expect(checkParts(empty, withDetail)).toEqual([
        '"top_01_cosmonaut_suit__collar_lod0" is empty (no triangles)',
      ]);
    });
  });

  it('reports an orphan once and does not judge what is inside it', () => {
    const json = build([...required, 'top_09_unlisted']);
    const orphan = find(json, 'top_09_unlisted');
    orphan.children = orphan.children!.filter(
      (i) => json.nodes![i].name !== 'top_09_unlisted_lod1',
    );
    expect(checkParts(json, config)).toEqual([
      'orphan node "top_09_unlisted" under Parts is not in the catalog',
    ]);
  });
});
