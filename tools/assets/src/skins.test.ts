import type { Document, Node } from '@gltf-transform/core';
import { describe, expect, it } from 'vitest';
import { type RigContract, lodJoints } from './gates/rig';
import { type LodBand } from './lod';
import { type Influences, node, rigDocument, testContract } from './rigTesting';
import { remapSkins } from './skins';

type Resolved = Map<string, number>[];

/** Per vertex, the weight on each named joint, read through whatever skin the node uses now. */
function resolve(target: Node): Resolved {
  const names = target
    .getSkin()!
    .listJoints()
    .map((joint) => joint.getName());
  const primitive = target.getMesh()!.listPrimitives()[0];
  const joints = primitive.getAttribute('JOINTS_0')!;
  const weights = primitive.getAttribute('WEIGHTS_0')!;
  const j = [0, 0, 0, 0];
  const w = [0, 0, 0, 0];
  return Array.from({ length: joints.getCount() }, (_, vertex) => {
    joints.getElement(vertex, j);
    weights.getElement(vertex, w);
    const byName = new Map<string, number>();
    for (let slot = 0; slot < 4; slot++) {
      if (w[slot] > 0) byName.set(names[j[slot]], Math.round(w[slot] * 1e6) / 1e6);
    }
    return byName;
  });
}

const bands: LodBand[] = ['lod0', 'lod1', 'lod2'];
const lodNode = (doc: Document, band: LodBand) => node(doc, `body_${band}`);

describe('remapSkins', () => {
  it('rebuilds one skin per band, in contract order, with the contract bind matrices', () => {
    const doc = rigDocument();
    expect(remapSkins(doc, testContract)).toEqual([]);

    for (const band of bands) {
      const skin = lodNode(doc, band).getSkin()!;
      const names = lodJoints(testContract, band);
      expect(skin.getName()).toBe(`skin_${band}`);
      expect(skin.listJoints().map((joint) => joint.getName())).toEqual(names);
      const ibms = skin.getInverseBindMatrices()!;
      names.forEach((name, index) => {
        const expected = testContract.joints.find((joint) => joint.name === name)!.ibm;
        expect(ibms.getElement(index, new Array<number>(16))).toEqual(expected);
      });
    }
    expect(doc.getRoot().listSkins()).toHaveLength(3);
  });

  it('keeps every vertex on the same named joints with the same weights', () => {
    const doc = rigDocument();
    const before = bands.map((band) => resolve(lodNode(doc, band)));
    expect(before[0][3].get('j03_arm')).toBe(0.6);
    expect(remapSkins(doc, testContract)).toEqual([]);
    expect(bands.map((band) => resolve(lodNode(doc, band)))).toEqual(before);
  });

  it('rewrites a mesh that two nodes share only once', () => {
    const doc = rigDocument();
    const before = resolve(lodNode(doc, 'lod0'));
    const twin = doc
      .createNode('belt_lod0')
      .setMesh(lodNode(doc, 'lod0').getMesh())
      .setSkin(lodNode(doc, 'lod0').getSkin());
    expect(remapSkins(doc, testContract)).toEqual([]);
    expect(resolve(twin)).toEqual(before);
    expect(resolve(lodNode(doc, 'lod0'))).toEqual(before);
    expect(twin.getSkin()).toBe(lodNode(doc, 'lod0').getSkin());
  });

  it('refuses a mesh that two LOD bands share: its joint indices cannot satisfy both skins', () => {
    const doc = rigDocument();
    lodNode(doc, 'lod1').setMesh(lodNode(doc, 'lod0').getMesh());
    expect(remapSkins(doc, testContract)).toEqual([
      '"body_lod1" shares its joint data with "body_lod0" of another LOD band; each band needs its own mesh',
    ]);
  });

  it('reports weight on a joint that the band does not keep', () => {
    const doc = rigDocument({
      vertices: {
        lod1: [
          [
            ['j03_arm', 0.3],
            ['j02_spine', 0.7],
          ],
        ],
      },
    });
    expect(remapSkins(doc, testContract)).toEqual([
      '"body_lod1": weight on joint "j03_arm", which lod1 does not keep',
    ]);
  });

  it('points unused slots of a dropped joint at joint 0 (no false positive)', () => {
    // Exported index 0 is j04_head; a band that drops the head must not keep that index.
    const contract: RigContract = {
      ...testContract,
      lods: { ...testContract.lods, lod1: ['j00_root', 'j01_hips', 'j02_spine'] },
    };
    const doc = rigDocument({
      vertices: {
        lod1: [
          [
            ['j00_root', 0.5],
            ['j01_hips', 0.5],
          ],
          [['j02_spine', 1]],
        ],
      },
    });
    expect(remapSkins(doc, contract)).toEqual([]);
    const joints = lodNode(doc, 'lod1').getMesh()!.listPrimitives()[0].getAttribute('JOINTS_0')!;
    expect(Array.from(joints.getArray()!).every((index) => index < 3)).toBe(true);
  });

  it('reports a joint that the exported skin lacks and leaves the original skin in place', () => {
    const doc = rigDocument({
      exportedJoints: ['j04_head', 'j00_root', 'j01_hips', 'j02_spine'],
      vertices: { lod0: [[['j02_spine', 1]]] },
    });
    expect(remapSkins(doc, testContract)).toEqual(['lod0: the exported skin lacks joints j03_arm']);
    expect(lodNode(doc, 'lod0').getSkin()!.getName()).toBe('Armature');
  });

  it('reports a skinned node that is not a LOD node', () => {
    const doc = rigDocument();
    lodNode(doc, 'lod0').setName('body_proxy');
    expect(remapSkins(doc, testContract)).toEqual(['skinned node "body_proxy" is not a LOD node']);
  });

  it.each(['JOINTS_0', 'WEIGHTS_0'])('reports a skinned primitive that has no %s', (attribute) => {
    const doc = rigDocument();
    lodNode(doc, 'lod1').getMesh()!.listPrimitives()[0].setAttribute(attribute, null);
    expect(remapSkins(doc, testContract)).toEqual([
      '"body_lod1" is skinned but a primitive has no JOINTS_0 or WEIGHTS_0',
    ]);
  });

  it('takes the joints from the exported skin, not from another node with the same name', () => {
    const doc = rigDocument();
    const arm = node(doc, 'j03_arm');
    // e.g. an object named like a bone; it is created later, so a lookup over all nodes by name
    // would pick it instead of the bone
    const stray = doc.createNode('j03_arm');
    expect(remapSkins(doc, testContract)).toEqual([]);
    const joints = lodNode(doc, 'lod0').getSkin()!.listJoints();
    expect(joints).toContain(arm);
    expect(joints).not.toContain(stray);
  });

  it('reports an exported skin without bind matrices and leaves it in place', () => {
    const doc = rigDocument();
    doc.getRoot().listSkins()[0].setInverseBindMatrices(null);
    expect(remapSkins(doc, testContract)).toEqual(
      bands.map((band) => `${band}: the exported skin has no inverse bind matrices`),
    );
    expect(lodNode(doc, 'lod0').getSkin()!.getName()).toBe('Armature');
  });

  it('treats a weight of 1e-7 on a dropped joint as noise, and 1e-5 as skinning', () => {
    const lod1 = (weight: number): Influences[] => [
      [
        ['j02_spine', 1 - weight],
        ['j03_arm', weight],
      ],
    ];
    expect(remapSkins(rigDocument({ vertices: { lod1: lod1(1e-7) } }), testContract)).toEqual([]);
    expect(remapSkins(rigDocument({ vertices: { lod1: lod1(1e-5) } }), testContract)).toEqual([
      '"body_lod1": weight on joint "j03_arm", which lod1 does not keep',
    ]);
  });

  it('refuses a document that already has more than one skin', () => {
    const doc = rigDocument();
    doc.createSkin('second');
    expect(remapSkins(doc, testContract)).toEqual(['expected one exported skin, found 2']);
  });

  it('leaves a document without skins alone', () => {
    const doc = rigDocument();
    doc.getRoot().listSkins()[0].dispose();
    expect(remapSkins(doc, testContract)).toEqual([]);
  });
});
