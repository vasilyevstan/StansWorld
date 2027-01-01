import { describe, expect, it } from 'vitest';
import { RigContractError, parseRigContract } from './rigContract';

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

type Raw = {
  version: unknown;
  joints: Record<string, unknown>[] | unknown;
  lods?: unknown;
};

const valid = (): Raw => ({
  version: 1,
  joints: [
    { name: 'j00_root', parent: null, ibm: identity },
    { name: 'j01_spine', parent: 'j00_root', ibm: identity },
    { name: 'j02_head', parent: 'j01_spine', ibm: identity },
  ],
  lods: { lod1: ['j00_root', 'j02_head'], lod2: ['j00_root'] },
});

const joint = (raw: Raw, index: number) => (raw.joints as Record<string, unknown>[])[index];

describe('parseRigContract', () => {
  it('reads a valid contract as it was written', () => {
    expect(parseRigContract(valid())).toEqual(valid());
  });

  it('treats a missing lods table as no LOD reduction', () => {
    const raw = valid();
    delete raw.lods;
    expect(parseRigContract(raw).lods).toEqual({});
  });

  it('reads the JSON text the baseline writes back to the same contract', () => {
    expect(parseRigContract(JSON.parse(JSON.stringify(valid())))).toEqual(valid());
  });

  it.each<[string, (raw: Raw) => void, RegExp]>([
    ['a wrong version', (raw) => void (raw.version = 2), /a rig contract is/],
    ['no joints', (raw) => void (raw.joints = []), /a rig contract is/],
    ['joints that are not a list', (raw) => void (raw.joints = {}), /a rig contract is/],
    [
      'a joint that is not an object',
      (raw) => void ((raw.joints as unknown[])[1] = 'j01'),
      /joint 1 must be an object/,
    ],
    [
      'a joint name without an id',
      (raw) => void (joint(raw, 1).name = 'spine'),
      /the name must look like j00_root/,
    ],
    [
      'an upper-case joint name',
      (raw) => void (joint(raw, 1).name = 'j01_Spine'),
      /the name must look like/,
    ],
    ['a one-digit id', (raw) => void (joint(raw, 1).name = 'j1_spine'), /the name must look like/],
    [
      'a joint listed twice',
      (raw) => void (joint(raw, 2).name = 'j01_spine'),
      /"j01_spine" is listed twice/,
    ],
    [
      'ids that are not ascending',
      (raw) => void (joint(raw, 2).name = 'j00_aaa'),
      /"j00_aaa" is not in ascending id order/,
    ],
    [
      'a root with a parent',
      (raw) => void (joint(raw, 0).parent = 'j01_spine'),
      /is the root and must have parent null/,
    ],
    [
      'a parent that is unknown',
      (raw) => void (joint(raw, 1).parent = 'j09_x'),
      /the parent must be an earlier joint/,
    ],
    [
      'a parent that comes later',
      (raw) => void (joint(raw, 1).parent = 'j02_head'),
      /the parent must be an earlier joint/,
    ],
    [
      'a joint without a parent',
      (raw) => void (joint(raw, 1).parent = null),
      /the parent must be an earlier joint/,
    ],
    [
      'a bind matrix of 15 numbers',
      (raw) => void (joint(raw, 1).ibm = identity.slice(1)),
      /ibm must be 16 numbers/,
    ],
    [
      'a bind matrix with a text entry',
      (raw) => void (joint(raw, 1).ibm = [...identity.slice(1), '1']),
      /ibm must be 16 numbers/,
    ],
    [
      'a bind matrix with an infinite entry',
      (raw) => void (joint(raw, 1).ibm = [...identity.slice(1), Infinity]),
      /ibm must be 16 numbers/,
    ],
    ['lods that are not an object', (raw) => void (raw.lods = []), /lods must be an object/],
    [
      'a band that does not exist',
      (raw) => void (raw.lods = { lod9: ['j00_root'] }),
      /"lod9" is not a LOD band/,
    ],
    [
      'a band list that is not a list',
      (raw) => void (raw.lods = { lod1: 'j00_root' }),
      /lod1: must be a list of joint names/,
    ],
    [
      'a band list with a non-string',
      (raw) => void (raw.lods = { lod1: ['j00_root', 7] }),
      /lod1: must be a list of joint names/,
    ],
    [
      'a band that keeps a joint the rig lacks',
      (raw) => void (raw.lods = { lod1: ['j00_root', 'j09_x'] }),
      /lod1: lists a joint that the rig does not have/,
    ],
    [
      'a band out of the rig order',
      (raw) => void (raw.lods = { lod1: ['j00_root', 'j02_head', 'j01_spine'] }),
      /lod1: joints must be unique and in the rig's order/,
    ],
    [
      'a band that repeats a joint',
      (raw) => void (raw.lods = { lod1: ['j00_root', 'j01_spine', 'j01_spine'] }),
      /lod1: joints must be unique/,
    ],
    [
      'a band without the root',
      (raw) => void (raw.lods = { lod1: ['j01_spine', 'j02_head'] }),
      /lod1: must keep the root joint/,
    ],
    ['an empty band', (raw) => void (raw.lods = { lod1: [] }), /lod1: must keep the root joint/],
  ])('rejects %s', (_name, damage, expected) => {
    const raw = valid();
    damage(raw);
    expect(() => parseRigContract(raw)).toThrow(RigContractError);
    expect(() => parseRigContract(raw)).toThrow(expected);
  });

  it.each([null, 'text', 7, [], undefined])('rejects %j instead of a contract', (value) => {
    expect(() => parseRigContract(value)).toThrow(RigContractError);
  });
});
