import { describe, expect, it } from 'vitest';
import {
  type GltfJson,
  childrenOf,
  findNodes,
  isIdentityTransform,
  nodeName,
  nodesOf,
  parentMap,
  triangleCount,
} from './gltfJson';

const tree: GltfJson = {
  nodes: [{ name: 'root', children: [1, 2] }, { name: 'a' }, { children: [3] }, { name: 'a' }],
};

describe('node lookups', () => {
  it('names a node, and falls back to its index for an unnamed node or one that does not exist', () => {
    expect(nodeName(tree, 1)).toBe('a');
    expect(nodeName(tree, 2)).toBe('#2');
    expect(nodeName(tree, 9)).toBe('#9');
  });

  it('lists the children of a node, and none for a leaf or a node that does not exist', () => {
    expect(childrenOf(tree, 0)).toEqual([1, 2]);
    expect(childrenOf(tree, 1)).toEqual([]);
    expect(childrenOf(tree, 9)).toEqual([]);
  });

  it('finds every node of a name in order, and none for a name that is not there', () => {
    expect(findNodes(tree, 'a')).toEqual([1, 3]);
    expect(findNodes(tree, 'root')).toEqual([0]);
    expect(findNodes(tree, 'none')).toEqual([]);
  });

  it('maps each child to its parent', () => {
    expect([...parentMap(tree)]).toEqual([
      [1, 0],
      [2, 0],
      [3, 2],
    ]);
  });

  it('reads a document without nodes as an empty one', () => {
    expect(nodesOf({})).toEqual([]);
    expect(findNodes({}, 'a')).toEqual([]);
    expect(parentMap({}).size).toBe(0);
  });
});

describe('triangleCount', () => {
  const mesh = (primitives: NonNullable<GltfJson['meshes']>[number]['primitives']): GltfJson => ({
    meshes: [{ primitives }],
    accessors: [{ count: 9 }, { count: 30 }, { count: 6 }],
  });

  it('counts the indices of an indexed primitive, and the positions of one without indices', () => {
    expect(triangleCount(mesh([{ attributes: { POSITION: 0 }, indices: 1 }]), 0)).toBe(10);
    expect(triangleCount(mesh([{ attributes: { POSITION: 0 } }]), 0)).toBe(3);
  });

  it('counts a primitive with the triangle mode written out, and adds the primitives of a mesh', () => {
    const json = mesh([{ attributes: { POSITION: 0 }, mode: 4 }, { attributes: { POSITION: 2 } }]);
    expect(triangleCount(json, 0)).toBe(5);
  });

  it.each([0, 1, 3, 5, 6])(
    'refuses a primitive with mode %i, which is not a triangle list',
    (mode) => {
      expect(() => triangleCount(mesh([{ attributes: { POSITION: 0 }, mode }]), 0)).toThrow(
        'mesh 0 is not a triangle list',
      );
    },
  );

  it('counts no triangles for a mesh that does not exist', () => {
    expect(triangleCount(mesh([{ attributes: { POSITION: 0 } }]), 4)).toBe(0);
    expect(triangleCount({}, 0)).toBe(0);
  });
});

describe('isIdentityTransform', () => {
  it('accepts a node without a transform and one that spells the identity out', () => {
    expect(isIdentityTransform({})).toBe(true);
    expect(
      isIdentityTransform({
        translation: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        scale: [1, 1, 1],
      }),
    ).toBe(true);
  });

  it.each([
    ['translation', { translation: [0, 0, 0.1] }],
    ['translation in x', { translation: [0.1, 0, 0] }],
    ['rotation', { rotation: [0, 0.1, 0, 1] }],
    ['the w of a rotation', { rotation: [0, 0, 0, 0] }],
    ['scale', { scale: [1, 1, 2] }],
    ['a scale of zero', { scale: [0, 0, 0] }],
  ])('refuses a node with %s', (_name, node) => {
    expect(isIdentityTransform(node)).toBe(false);
  });

  it('allows 1e-5 per component and no more, in each of the three properties', () => {
    const inside = 9e-6;
    const outside = 1.1e-5;
    expect(
      isIdentityTransform({
        translation: [inside, -inside, 0],
        rotation: [0, 0, inside, 1 - inside],
        scale: [1 + inside, 1, 1 - inside],
      }),
    ).toBe(true);
    expect(isIdentityTransform({ translation: [0, outside, 0] })).toBe(false);
    expect(isIdentityTransform({ rotation: [0, 0, 0, 1 - outside] })).toBe(false);
    expect(isIdentityTransform({ scale: [1, 1 + outside, 1] })).toBe(false);
    expect(isIdentityTransform({ translation: [1e-5, 0, 0] })).toBe(true);
  });

  it('takes a tolerance from the caller', () => {
    expect(isIdentityTransform({ translation: [0.05, 0, 0] }, 0.1)).toBe(true);
    expect(isIdentityTransform({ translation: [0.05, 0, 0] }, 0.01)).toBe(false);
  });

  describe('a matrix', () => {
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const with16 = (index: number, value: number) =>
      identity.map((entry, i) => (i === index ? value : entry));

    it('passes when it is the identity', () => {
      expect(isIdentityTransform({ matrix: identity })).toBe(true);
    });

    it.each([
      ['a translation in x', 12, 0.5],
      ['a translation in y', 13, -0.5],
      ['a translation in z', 14, 0.001],
      ['a scale', 0, 2],
      ['a shear', 4, 0.3],
      ['a w that is not 1', 15, 2],
    ])('fails with %s', (_name, index, value) => {
      expect(isIdentityTransform({ matrix: with16(index, value) })).toBe(false);
    });

    it('needs the other properties to be the identity as well', () => {
      expect(isIdentityTransform({ matrix: identity, translation: [0, 1, 0] })).toBe(false);
    });
  });

  it('treats a rotation and its negative as the same rotation, and no other length as the identity', () => {
    expect(isIdentityTransform({ rotation: [0, 0, 0, -1] })).toBe(true);
    expect(isIdentityTransform({ rotation: [0, 0, 0, -0.5] })).toBe(false);
    expect(isIdentityTransform({ rotation: [0, 0, 1, 0] })).toBe(false);
    expect(isIdentityTransform({ rotation: [0, 0.1, 0, -1] })).toBe(false);
  });
});
