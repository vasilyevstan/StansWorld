import { describe, expect, it } from 'vitest';
import { checkParts } from './gates/parts';
import type { GltfJson } from './gltfJson';
import { characterJson } from './testing';
import { clipDocument } from './poseTesting';
import { TARGETS } from './targets';

const { parts, composition, bands } = TARGETS.cosmonaut.checks;
const extra = TARGETS.cosmonaut.checks.extra!;
const REGIONS = 7;

/** A synthetic cosmonaut pack: every part in every band, a 7-region body, the three named materials. */
function cosmonautPack(): GltfJson {
  const specs = parts.required.map((node) => ({
    node,
    details: [...(parts.detail?.[node] ?? [])],
  }));
  const json = characterJson(specs, bands, 100, parts.detailBands);
  const accessors = json.accessors!;
  const add = (min: number[], max: number[], count = 30) =>
    accessors.push({ count, min, max } as never) - 1;
  const primitive = (min: number[], max: number[], material: number) => ({
    attributes: { POSITION: add(min, max) },
    indices: add([0], [1]),
    material,
  });
  json.nodes!.forEach((node) => {
    if (node.mesh === undefined) return;
    const name = node.name!;
    if (/^body_/.test(name)) {
      json.meshes![node.mesh].primitives = Array.from({ length: REGIONS }, (_, r) =>
        primitive([-1, 1.2 - (r + 1) * 0.17, 0], [1, 1.2 - r * 0.17, 1], 0),
      );
    } else if (/^headwear_01_cosmonaut_dome/.test(name)) {
      json.meshes![node.mesh].primitives = [primitive([-1, 1.0, 0], [1, 1.262, 1], 2)];
    } else {
      const hair = /^hair_03_short_(lod|__)/.test(name) || name.startsWith('hair_03_short__');
      json.meshes![node.mesh].primitives = [primitive([-1, 0.2, 0], [1, 1.0, 1], hair ? 1 : 0)];
    }
  });
  (json as { materials?: unknown[] }).materials = [
    { name: 'cosmo_atlas', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } },
    { name: 'cosmo_hair', alphaMode: 'MASK', alphaCutoff: 0.5 },
    { name: 'cosmo_glass', alphaMode: 'BLEND' },
  ];
  json.textures = [{ source: 0 }];
  return json;
}
const nodeNamed = (json: GltfJson, name: string) => json.nodes!.find((n) => n.name === name)!;
const materialsOf = (json: GltfJson) =>
  (json as { materials: { alphaMode?: string; name: string }[] }).materials;

describe('the cosmonaut target wires its own gates', () => {
  it('is not promoted, so CI never builds a cosmonaut pack (these tests are its only pin)', () => {
    expect(TARGETS.cosmonaut.promote).toBe(false);
  });

  it('accepts a well-formed synthetic pack', () => {
    const json = cosmonautPack();
    expect(extra(json, clipDocument())).toEqual([]);
    expect(checkParts(json, parts)).toEqual([]);
  });

  it('runs the body region gate (MW1)', () => {
    const json = cosmonautPack();
    const body = json.meshes![nodeNamed(json, 'body_lodH').mesh!].primitives;
    [body[0], body[1]] = [body[1], body[0]];
    expect(extra(json, clipDocument())).toEqual([
      '"body_lodH" region "torso" is not below "head": the regions are out of catalog order',
    ]);
  });

  it('runs the submission class gate with the three named roles (MW2)', () => {
    const fourth = cosmonautPack();
    materialsOf(fourth).push({ name: 'cosmo_extra', alphaMode: 'MASK' });
    fourth.meshes![nodeNamed(fourth, 'hair_03_short_lodH').mesh!].primitives[0].material = 3;
    expect(extra(fourth, clipDocument()).join('\n')).toContain(
      'lodH: material "cosmo_extra" is not one of the atlas, hair and glass materials',
    );
    const swapped = cosmonautPack();
    [materialsOf(swapped)[0].alphaMode, materialsOf(swapped)[2].alphaMode] = ['BLEND', undefined];
    expect(extra(swapped, clipDocument()).join('\n')).toContain(
      '"cosmo_atlas" is BLEND, expected OPAQUE',
    );
  });

  it('runs the height gate against the recorded total (MW3, MW4)', () => {
    const tall = cosmonautPack();
    const dome = nodeNamed(tall, 'headwear_01_cosmonaut_dome_lodH');
    (
      tall.accessors![tall.meshes![dome.mesh!].primitives[0].attributes.POSITION] as never as {
        max: number[];
      }
    ).max[1] = 1.6;
    expect(extra(tall, clipDocument())).toEqual([
      'lodH: the bare body is 0.945 m of a 1.262 m composition, expected 1.2 m +/- 0.05',
    ]);
  });

  it('runs the lod0 hair lock ceiling (MW9): the lower lock rows that hung free are not back', () => {
    const json = cosmonautPack();
    const hair = nodeNamed(json, 'hair_03_short_lod0');
    const primitive = json.meshes![hair.mesh!].primitives[0];
    json.accessors![primitive.indices!].count = 740 * 3;
    expect(extra(json, clipDocument())).toEqual([]);
    json.accessors![primitive.indices!].count = 820 * 3;
    expect(extra(json, clipDocument())).toEqual([
      'lod0: the main hair mesh has 820 triangles, over the 740 the lock rows allow (the 7fbb69c lower lock rows made 820)',
    ]);
  });

  it('fails closed when the pose gates get no decoded pack (GT2)', () => {
    expect(extra(cosmonautPack())).toEqual(['the pose gates need the decoded pack']);
  });

  it('runs the clip structure gate on the decoded pack (gate 1)', () => {
    const json = cosmonautPack();
    const decoded = clipDocument();
    const [clip] = decoded.getRoot().listAnimations();
    clip.setName('walk');
    expect(extra(json, decoded)).toEqual([
      'the pack has 0 clips named "idle", expected 1',
      'the pack has a clip "walk", which is not one of the four',
    ]);
  });

  it('pins the bands, the detail bands, the catalog detail lists and the density floors (MW5-MW8)', () => {
    expect(bands).toEqual(['lodH', 'lod0', 'lod1', 'lod2']);
    expect(parts.detailBands).toEqual(['lodH', 'lod0']);
    expect(parts.detail?.top_01_cosmonaut_suit?.length).toBeGreaterThan(0);
    expect(parts.detail?.body).toContain('eyes');
    expect(composition).not.toContain('hair_03_short_cropped');
    const atlas = TARGETS.cosmonaut.checks.density.find((rule) =>
      rule.material.test('cosmo_atlas'),
    )!;
    expect(atlas.min.lodH).toBe(768);
  });

  // Only assets:verify re-derives the E1 fixture and CI never runs it, so this flag is its one guard.
  it('asks assets:verify to re-derive the E1 pose fixture', () => {
    expect(TARGETS.cosmonaut.verifiesPoseFixture).toBe(true);
    expect(TARGETS.fixture.verifiesPoseFixture).toBeUndefined();
  });
});
