import { BufferAttribute, BufferGeometry } from 'three';
import { describe, expect, it } from 'vitest';
import { CharacterRuntimeError } from './errors';
import { mergeClass } from './merge';

// A skinned part: positions, joint indices and weights, and an index list.
function part(vertices: number, triangles: number, joint: number): BufferGeometry {
  const g = new BufferGeometry();
  const position = new Float32Array(vertices * 3).map((_, i) => i + joint * 1000);
  g.setAttribute('position', new BufferAttribute(position, 3));
  g.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(vertices * 4).fill(joint), 4));
  g.setAttribute('skinWeight', new BufferAttribute(new Float32Array(vertices * 4).fill(0.25), 4));
  const index = new Uint16Array(triangles * 3).map((_, i) => i % vertices);
  g.setIndex(new BufferAttribute(index, 1));
  return g;
}

describe('mergeClass', () => {
  it('has the summed vertices and triangles of its parts and keeps each part\u2019s joints', () => {
    const parts = [part(10, 4, 1), part(7, 3, 2), part(5, 2, 3)];
    const merged = mergeClass(parts);
    expect(merged.getAttribute('position').count).toBe(22);
    expect((merged.getIndex() as BufferAttribute).count).toBe((4 + 3 + 2) * 3);
    const joints = merged.getAttribute('skinIndex');
    expect(joints.getX(0)).toBe(1);
    expect(joints.getX(10)).toBe(2);
    expect(joints.getX(17)).toBe(3);
    // indices of the second part are moved past the first part's vertices
    expect((merged.getIndex() as BufferAttribute).getX(4 * 3)).toBe(10);
  });

  it('does not change the parts it was given', () => {
    const a = part(4, 2, 1);
    mergeClass([a, part(4, 2, 2)]);
    expect(a.getAttribute('position').count).toBe(4);
  });

  it('refuses each way two parts can differ, and names the class mismatch', () => {
    const base = (): BufferGeometry => part(4, 2, 1);
    const flat = base();
    flat.setIndex(null);
    const wideJoints = base();
    wideJoints.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(4 * 2), 2));
    const normalized = base();
    normalized.setAttribute(
      'skinIndex',
      new BufferAttribute(new Uint16Array(4 * 4).fill(1), 4, true),
    );
    const otherSize = base();
    otherSize.setAttribute('position', new BufferAttribute(new Float32Array(4 * 2), 2));
    for (const odd of [flat, wideJoints, normalized, otherSize]) {
      expect(() => mergeClass([base(), odd])).toThrow(/differ in attributes/);
      expect(() => mergeClass([odd, base()])).toThrow(/differ in attributes/);
    }
  });

  it('refuses parts whose attributes do not match, and an empty list', () => {
    const odd = part(4, 2, 2);
    odd.deleteAttribute('skinWeight');
    expect(() => mergeClass([part(4, 2, 1), odd])).toThrow(CharacterRuntimeError);
    expect(() => mergeClass([])).toThrow(CharacterRuntimeError);
  });
});
