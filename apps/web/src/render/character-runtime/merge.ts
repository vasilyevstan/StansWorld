import { BufferAttribute, type BufferGeometry } from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { CharacterRuntimeError } from './errors';

// One geometry from the parts of a material class, so the class is one draw. The parts must have
// the same attributes (names, sizes, types); the inputs are left as they are.
export function mergeClass(parts: readonly BufferGeometry[]): BufferGeometry {
  if (parts.length === 0)
    throw new CharacterRuntimeError('attribute-mismatch', 'there are no parts to merge');
  const shape = (g: BufferGeometry): string =>
    Object.entries(g.attributes)
      .map(([name, a]) => {
        const attribute = a as BufferAttribute;
        return `${name}:${attribute.itemSize}:${attribute.array.constructor.name}:${attribute.normalized}`;
      })
      .sort()
      .join(',') + (g.index ? ':indexed' : ':flat');
  const first = shape(parts[0]);
  for (const part of parts)
    if (shape(part) !== first)
      throw new CharacterRuntimeError(
        'attribute-mismatch',
        `parts of one class differ in attributes: ${first} against ${shape(part)}`,
      );
  const merged = mergeGeometries(parts as BufferGeometry[], false);
  if (!merged)
    throw new CharacterRuntimeError('attribute-mismatch', 'the parts could not be merged');
  return merged;
}
