import { Document } from '@gltf-transform/core';
import { describe, expect, it } from 'vitest';
import { exportedOrder, node, rigDocument, testContract, toJson } from '../rigTesting';
import { remapSkins } from '../skins';
import { checkRigData, checkRigStructure, rigFromDocument } from './rig';

/** The exported skin's inverse bind matrix of one joint, as a mutable view. */
function ibmOf(doc: Document, joint: string) {
  const skin = doc.getRoot().listSkins()[0];
  const accessor = skin.getInverseBindMatrices()!;
  const index = exportedOrder.indexOf(joint);
  return {
    get: () => accessor.getElement(index, new Array<number>(16)),
    set: (values: number[]) => accessor.setElement(index, values),
  };
}

const primitiveOf = (doc: Document, mesh: string) =>
  doc
    .getRoot()
    .listMeshes()
    .find((candidate) => candidate.getName() === mesh)!
    .listPrimitives()[0];

describe('G5 rig contract from a document', () => {
  it('orders joints by their stable id, whatever order the exporter used', () => {
    const doc = rigDocument();
    expect(doc.getRoot().listSkins()[0].listJoints()[0].getName()).toBe('j04_head');
    expect(rigFromDocument(doc, testContract.lods)).toEqual(testContract);
  });

  it('gives the same contract after the skins are remapped', () => {
    const doc = rigDocument();
    expect(remapSkins(doc, testContract)).toEqual([]);
    expect(rigFromDocument(doc, testContract.lods)).toEqual(testContract);
  });

  it('rounds the bind matrices to six digits', () => {
    const doc = rigDocument();
    const spine = ibmOf(doc, 'j02_spine');
    const values = spine.get();
    values[12] = 0.123456789;
    values[13] = -0.7500004;
    spine.set(values);
    const { ibm } = rigFromDocument(doc, testContract.lods).joints.find(
      (joint) => joint.name === 'j02_spine',
    )!;
    expect(ibm[12]).toBe(0.123457);
    expect(ibm[13]).toBe(-0.75);
  });

  it('refuses a document without a skin', () => {
    expect(() => rigFromDocument(new Document())).toThrow('the document has no skin');
  });
});

describe('G5 rig structure (glTF JSON)', () => {
  it('passes after the skins are remapped, with the arm dropped at lower LODs', async () => {
    const doc = rigDocument();
    expect(remapSkins(doc, testContract)).toEqual([]);
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([]);
  });

  it('fails on the raw export, whose one skin lists every joint in Blender order', async () => {
    const findings = checkRigStructure(await toJson(rigDocument()), testContract);
    expect(findings).toEqual([
      '"body_lod0": skin joints differ from the lod0 joints of the rig contract',
      '"body_lod1": skin joints differ from the lod1 joints of the rig contract',
      '"body_lod2": skin joints differ from the lod2 joints of the rig contract',
    ]);
  });

  it('fails on a mismatched joint (renamed)', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    node(doc, 'j03_arm').setName('j03_arms');
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([
      'rig joint "j03_arm" found 0 times, expected once',
      '"body_lod0": skin joints differ from the lod0 joints of the rig contract',
    ]);
  });

  it('fails on a joint that moved to another parent', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    node(doc, 'j01_hips').addChild(node(doc, 'j04_head'));
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([
      'rig joint "j04_head" has parent "j01_hips", expected "j02_spine"',
    ]);
  });

  it('fails on a duplicated joint name', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    node(doc, 'j00_root').addChild(doc.createNode('j03_arm'));
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([
      'rig joint "j03_arm" found 2 times, expected once',
    ]);
  });

  it('fails on a LOD mesh that is not skinned', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    node(doc, 'body_lod1').setSkin(null);
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([
      '"body_lod1" holds a LOD mesh but is not skinned',
    ]);
  });

  it('leaves a LOD node that holds no mesh to the parts gate', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    doc.createNode('belt_lod2');
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([]);
  });

  it('fails on a skinned primitive that lacks joints or weights', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    primitiveOf(doc, 'body_lod0').setAttribute('WEIGHTS_0', null);
    primitiveOf(doc, 'body_lod2').setAttribute('JOINTS_0', null);
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([
      '"body_lod0" is skinned but a primitive has no JOINTS_0 or WEIGHTS_0',
      '"body_lod2" is skinned but a primitive has no JOINTS_0 or WEIGHTS_0',
    ]);
  });

  describe('the accessors that carry the joints and the weights', () => {
    type Data = Float32Array | Uint8Array | Uint16Array | Uint32Array;
    const JOINTS = '"body_lod0": JOINTS_0 must be VEC4 of unsigned bytes or shorts, not normalised';
    const WEIGHTS =
      '"body_lod0": WEIGHTS_0 must be VEC4 of floats or normalised unsigned bytes or shorts';

    /** Replace one attribute of `body_lod0` with an accessor of another kind and check the rig. */
    async function withAttribute(
      attribute: 'JOINTS_0' | 'WEIGHTS_0',
      type: 'VEC3' | 'VEC4' | 'SCALAR',
      array: Data,
      normalized = false,
    ) {
      const doc = rigDocument();
      remapSkins(doc, testContract);
      const replacement = doc
        .createAccessor()
        .setType(type)
        .setArray(array as never)
        .setNormalized(normalized)
        .setBuffer(doc.getRoot().listBuffers()[0]);
      primitiveOf(doc, 'body_lod0').setAttribute(attribute, replacement);
      return checkRigStructure(await toJson(doc), testContract);
    }

    it('passes the accessors a pipeline writes (false-positive control)', async () => {
      const doc = rigDocument();
      remapSkins(doc, testContract);
      expect(checkRigStructure(await toJson(doc), testContract)).toEqual([]);
    });

    it.each<[string, 'VEC3' | 'VEC4', Data, boolean]>([
      ['unsigned shorts', 'VEC4', new Uint16Array(16), false],
      ['unsigned bytes', 'VEC4', new Uint8Array(16), false],
    ])('accepts joints as VEC4 of %s', async (_name, type, array, normalized) => {
      expect(await withAttribute('JOINTS_0', type, array, normalized)).toEqual([]);
    });

    it.each<[string, 'VEC3' | 'VEC4' | 'SCALAR', Data, boolean]>([
      ['floats', 'VEC4', new Float32Array(16), false],
      ['unsigned ints', 'VEC4', new Uint32Array(16), false],
      ['normalised bytes', 'VEC4', new Uint8Array(16), true],
      ['three components', 'VEC3', new Uint8Array(12), false],
      ['one component', 'SCALAR', new Uint8Array(4), false],
    ])('fails joints that are %s', async (_name, type, array, normalized) => {
      const findings = await withAttribute('JOINTS_0', type, array, normalized);
      expect(findings).toContain(JOINTS);
    });

    it('fails joints that are the position data', async () => {
      const doc = rigDocument();
      remapSkins(doc, testContract);
      const primitive = primitiveOf(doc, 'body_lod0');
      primitive.setAttribute('JOINTS_0', primitive.getAttribute('POSITION'));
      expect(checkRigStructure(await toJson(doc), testContract)).toEqual([JOINTS]);
    });

    it.each<[string, Data, boolean]>([
      ['floats', new Float32Array(16), false],
      ['normalised unsigned bytes', new Uint8Array(16), true],
      ['normalised unsigned shorts', new Uint16Array(16), true],
    ])('accepts weights as VEC4 of %s', async (_name, array, normalized) => {
      expect(await withAttribute('WEIGHTS_0', 'VEC4', array, normalized)).toEqual([]);
    });

    it.each<[string, 'VEC3' | 'VEC4' | 'SCALAR', Data, boolean]>([
      ['bytes that are not normalised', 'VEC4', new Uint8Array(16), false],
      ['shorts that are not normalised', 'VEC4', new Uint16Array(16), false],
      ['floats in three components', 'VEC3', new Float32Array(12), false],
      ['one float', 'SCALAR', new Float32Array(4), false],
    ])('fails weights that are %s', async (_name, type, array, normalized) => {
      const findings = await withAttribute('WEIGHTS_0', type, array, normalized);
      expect(findings).toContain(WEIGHTS);
    });

    it('fails weights that are the position data', async () => {
      const doc = rigDocument();
      remapSkins(doc, testContract);
      const primitive = primitiveOf(doc, 'body_lod0');
      primitive.setAttribute('WEIGHTS_0', primitive.getAttribute('POSITION'));
      expect(checkRigStructure(await toJson(doc), testContract)).toEqual([WEIGHTS]);
    });

    it.each<['JOINTS_0' | 'WEIGHTS_0', number]>([
      ['JOINTS_0', 3],
      ['JOINTS_0', 5],
      ['WEIGHTS_0', 3],
      ['WEIGHTS_0', 5],
    ])('fails %s with %i elements when the primitive has 4 positions', async (attribute, count) => {
      const array =
        attribute === 'JOINTS_0' ? new Uint8Array(count * 4) : new Float32Array(count * 4);
      expect(await withAttribute(attribute, 'VEC4', array)).toEqual([
        `"body_lod0": ${attribute} has ${count} elements for 4 positions`,
      ]);
    });

    it('reports a wrong type and a wrong count together, once each', async () => {
      expect(await withAttribute('JOINTS_0', 'VEC4', new Float32Array(12))).toEqual([
        JOINTS,
        '"body_lod0": JOINTS_0 has 3 elements for 4 positions',
      ]);
    });

    it('does not judge an accessor that does not exist: the shape gate reports that', async () => {
      const doc = rigDocument();
      remapSkins(doc, testContract);
      const json = await toJson(doc);
      const mesh = json.meshes!.find((candidate) => candidate.name === 'body_lod0')!;
      mesh.primitives[0].attributes.JOINTS_0 = 99;
      mesh.primitives[0].attributes.WEIGHTS_0 = 98;
      expect(checkRigStructure(json, testContract)).toEqual([]);
    });
  });

  it.each(['JOINTS_1', 'WEIGHTS_1', 'JOINTS_2'])(
    'fails on a primitive with a %s attribute: more than four influences per vertex',
    async (attribute) => {
      const doc = rigDocument();
      remapSkins(doc, testContract);
      const primitive = primitiveOf(doc, 'body_lod1');
      primitive.setAttribute(attribute, primitive.getAttribute('JOINTS_0'));
      expect(checkRigStructure(await toJson(doc), testContract)).toEqual([
        '"body_lod1" has more than four influences per vertex',
      ]);
    },
  );

  it('fails when two LOD bands share one mesh, and allows two nodes of one band to share it', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    doc
      .createNode('belt_lod0')
      .setMesh(node(doc, 'body_lod0').getMesh())
      .setSkin(node(doc, 'body_lod0').getSkin());
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([]);

    node(doc, 'body_lod1').setMesh(node(doc, 'body_lod0').getMesh());
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([
      '"body_lod0" and "body_lod1" share a mesh across LOD bands',
    ]);
  });

  it('fails on a track aimed at a node that is not a rig joint', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    const tail = doc.createNode('j05_tail');
    node(doc, 'j04_head').addChild(tail);
    const [animation] = doc.getRoot().listAnimations();
    const [channel] = animation.listChannels();
    animation.addChannel(
      doc
        .createAnimationChannel()
        .setTargetNode(tail)
        .setTargetPath('rotation')
        .setSampler(channel.getSampler()),
    );
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([
      'animation 0 has a track aimed at "j05_tail", which is not a rig joint',
    ]);
  });

  it('reports several tracks aimed at the same stray node once', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    const tail = doc.createNode('j05_tail');
    node(doc, 'j04_head').addChild(tail);
    const [animation] = doc.getRoot().listAnimations();
    const [channel] = animation.listChannels();
    for (const path of ['rotation', 'translation', 'scale'] as const) {
      animation.addChannel(
        doc
          .createAnimationChannel()
          .setTargetNode(tail)
          .setTargetPath(path)
          .setSampler(channel.getSampler()),
      );
    }
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([
      'animation 0 has a track aimed at "j05_tail", which is not a rig joint',
    ]);
  });

  it('fails on a track that names no node at all', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    const json = await toJson(doc);
    json.animations![0].channels.push({ target: { path: 'pointer' } });
    expect(checkRigStructure(json, testContract)).toEqual([
      'animation 0 has a track aimed at "nothing", which is not a rig joint',
    ]);
  });

  it('fails on a skinned node that is not a LOD node', async () => {
    const doc = rigDocument();
    remapSkins(doc, testContract);
    node(doc, 'body_lod0').setName('body_proxy');
    expect(checkRigStructure(await toJson(doc), testContract)).toEqual([
      'skinned node "body_proxy" is not a LOD node',
    ]);
  });
});

describe('G5 rig data (decoded, before compression)', () => {
  it('passes the raw export', () => {
    expect(checkRigData(rigDocument(), testContract)).toEqual([]);
  });

  it('fails on a perturbed inverse bind matrix', () => {
    const doc = rigDocument();
    const spine = ibmOf(doc, 'j02_spine');
    const values = spine.get();
    values[13] += 0.01;
    spine.set(values);
    expect(checkRigData(doc, testContract)).toEqual([
      'joint "j02_spine": inverse bind matrix differs from the rig contract',
    ]);
  });

  it('accepts float rounding noise in a bind matrix (false-positive control)', () => {
    const doc = rigDocument();
    const spine = ibmOf(doc, 'j02_spine');
    const values = spine.get();
    values[13] += 5e-5;
    spine.set(values);
    expect(checkRigData(doc, testContract)).toEqual([]);
  });

  it('allows a bind matrix to be off by 1e-4 and no more', () => {
    const offBy = (amount: number) => {
      const doc = rigDocument();
      const spine = ibmOf(doc, 'j02_spine');
      const values = spine.get();
      values[13] += amount;
      spine.set(values);
      return checkRigData(doc, testContract);
    };
    expect(offBy(9e-5)).toEqual([]);
    expect(offBy(1.5e-4)).toEqual([
      'joint "j02_spine": inverse bind matrix differs from the rig contract',
    ]);
  });

  it('fails on a vertex whose weights do not sum to 1', () => {
    const doc = rigDocument();
    primitiveOf(doc, 'body_lod0').getAttribute('WEIGHTS_0')!.setElement(1, [0.5, 0.2, 0, 0]);
    expect(checkRigData(doc, testContract)).toEqual([
      'mesh "body_lod0": 1 of 4 vertices have weights that do not sum to 1 (off by up to 0.300)',
    ]);
  });

  it('accepts weights that sum to 1 within the tolerance (false-positive control)', () => {
    const doc = rigDocument();
    primitiveOf(doc, 'body_lod0').getAttribute('WEIGHTS_0')!.setElement(0, [0.5, 0.5005, 0, 0]);
    expect(checkRigData(doc, testContract)).toEqual([]);
  });

  it('allows weights to miss a sum of 1 by 1e-3 and no more', () => {
    const second = (weight: number) => {
      const doc = rigDocument();
      primitiveOf(doc, 'body_lod0').getAttribute('WEIGHTS_0')!.setElement(0, [0.5, weight, 0, 0]);
      return checkRigData(doc, testContract);
    };
    expect(second(0.5009)).toEqual([]);
    expect(second(0.5015)).toHaveLength(1);
  });

  it.each([
    ['JOINTS_1', 'JOINTS_0'],
    ['WEIGHTS_1', 'WEIGHTS_0'],
  ])('fails on a %s attribute, which carries more than four influences', (extra, source) => {
    const doc = rigDocument();
    const primitive = primitiveOf(doc, 'body_lod0');
    primitive.setAttribute(extra, primitive.getAttribute(source));
    expect(checkRigData(doc, testContract)).toEqual([
      'mesh "body_lod0" has more than four influences per vertex',
    ]);
  });

  it('fails when a contract joint is missing from the skin', () => {
    const doc = rigDocument({
      exportedJoints: exportedOrder.filter((name) => name !== 'j03_arm'),
      vertices: { lod0: [[['j02_spine', 1]]] },
    });
    expect(checkRigData(doc, testContract)).toEqual([
      'rig joint "j03_arm" is missing from the skin',
    ]);
  });

  it('fails on a skin joint that the contract does not list', () => {
    const doc = rigDocument({
      extraJoints: ['j09_extra'],
      exportedJoints: [...exportedOrder, 'j09_extra'],
    });
    expect(checkRigData(doc, testContract)).toEqual([
      'skin joint "j09_extra" is not in the rig contract',
    ]);
  });
});
