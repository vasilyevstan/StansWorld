import { describe, expect, it } from 'vitest';
import type { DecodedPack } from '../decodedPack';
import { LOD1_LID_JOINTS, checkLod1Lids } from './poseGuard';

const NAMES = [...LOD1_LID_JOINTS, 'j30_tail_1'];

/** A lod1 skin of the given joints and one `eyelids` primitive with one vertex per entry of `weighted`. */
function pack(
  skinJoints: readonly string[],
  weighted: readonly string[],
  name = 'body__eyelids_lod1',
): DecodedPack {
  const nodes = skinJoints.map((joint) => ({
    name: joint,
    parent: -1,
    translation: [0, 0, 0] as [number, number, number],
    rotation: [0, 0, 0, 1] as [number, number, number, number],
    scale: [1, 1, 1] as [number, number, number],
  }));
  const joints = new Uint16Array(weighted.length * 4);
  const weights = new Float32Array(weighted.length * 4);
  weighted.forEach((joint, v) => {
    joints[v * 4] = skinJoints.indexOf(joint);
    weights[v * 4] = 1;
  });
  return {
    nodes,
    skins: [
      {
        joints: skinJoints.map((_, i) => i),
        inverseBind: new Float64Array(skinJoints.length * 16),
      },
    ],
    meshes: [
      {
        node: 0,
        name,
        skin: 0,
        primitives: [
          {
            positions: new Float32Array(weighted.length * 3),
            joints,
            weights,
            indices: new Uint32Array(0),
            material: 'atlas',
            alphaMode: 'OPAQUE',
            alphaCutoff: 0.5,
          },
        ],
      },
    ],
    animations: [],
  };
}

describe('the lod1 eyelid guard', () => {
  it('passes a lod1 skin with the four lid joints, each weighted by the lid primitives', () => {
    expect(checkLod1Lids(pack(NAMES, [...LOD1_LID_JOINTS]))).toEqual([]);
  });

  it.each(LOD1_LID_JOINTS)('fails when the skin drops %s', (joint) => {
    const skin = NAMES.filter((name) => name !== joint);
    const findings = checkLod1Lids(
      pack(
        skin,
        skin.filter((name) => name.startsWith('j2')),
      ),
    );
    expect(findings.join('\n')).toContain(`skin has no ${joint}`);
  });

  it.each(LOD1_LID_JOINTS)('fails when the eyelid primitives put no weight on %s', (joint) => {
    const findings = checkLod1Lids(
      pack(
        NAMES,
        LOD1_LID_JOINTS.filter((name) => name !== joint),
      ),
    );
    expect(findings.join('\n')).toContain(`no weight on ${joint}`);
  });

  it('fails when only one joint carries the weight', () => {
    const findings = checkLod1Lids(pack(NAMES, ['j22_lid_up_l', 'j22_lid_up_l']));
    expect(findings.filter((f) => f.includes('no weight on')).length).toBe(3);
  });

  it('fails when there is no lod1 eyelids mesh at all', () => {
    expect(checkLod1Lids(pack(NAMES, [...LOD1_LID_JOINTS], 'body_lod1')).join('\n')).toContain(
      'no lod1 eyelids',
    );
  });

  it('counts weight, not a listed joint index: a zero weight does not carry the joint', () => {
    const doc = pack(NAMES, [...LOD1_LID_JOINTS]);
    doc.meshes[0].primitives[0].weights[4 * 3] = 0;
    expect(checkLod1Lids(doc).join('\n')).toContain('no weight on j25_lid_lo_r');
  });

  it('does not look at lod0 or lodH eyelids', () => {
    expect(
      checkLod1Lids(pack(NAMES, [...LOD1_LID_JOINTS], 'body__eyelids_lod0')).join('\n'),
    ).toContain('no lod1 eyelids');
  });
});
