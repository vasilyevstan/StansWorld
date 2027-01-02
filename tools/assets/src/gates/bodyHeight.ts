import { type GltfJson, childrenOf, findNodes, nodesOf } from '../gltfJson';
import { type LodBand, lodNodeName } from '../lod';
import { positionBounds } from './bodyRegions';

/** The recorded height of the bare body and the tolerance the plan allows (plan 5.3). */
export const BARE_HEIGHT = { target: 1.2, tolerance: 0.05 };

function extentY(json: GltfJson, nodeNames: string[]): [number, number] | null {
  let low = Infinity;
  let high = -Infinity;
  for (const name of nodeNames) {
    const [index] = findNodes(json, name);
    const mesh = index === undefined ? undefined : nodesOf(json)[index].mesh;
    for (const primitive of mesh === undefined ? [] : (json.meshes?.[mesh]?.primitives ?? [])) {
      const bounds = positionBounds(json, primitive.attributes);
      if (!bounds) return null;
      low = Math.min(low, bounds.min[1]);
      high = Math.max(high, bounds.max[1]);
    }
  }
  return Number.isFinite(low) ? [low, high] : null;
}

/** Every mesh node of a composition in a band: each part's LOD child and its detail children. */
function compositionNodes(json: GltfJson, composition: readonly string[], band: LodBand): string[] {
  const names: string[] = [];
  for (const part of composition) {
    const [index] = findNodes(json, part);
    if (index === undefined) continue;
    for (const child of childrenOf(json, index)) {
      const name = nodesOf(json)[child].name ?? '';
      if (
        name === lodNodeName(part, band) ||
        (name.startsWith(`${part}__`) && name.endsWith(`_${band}`))
      ) {
        names.push(name);
      }
    }
  }
  return names;
}

/**
 * The bare body is 1.20 m (plan 5.3) and the dome sits on top of it (recorded 1.262 m overall).
 * Positions are quantised to one scene-wide scale, so a pack can only be judged by ratio: the bare
 * body over the whole worn composition must equal the recorded ratio. The absolute height is asserted
 * in Blender (`HEIGHT` line) where the positions are exact.
 */
export function checkBodyHeight(
  json: GltfJson,
  composition: readonly string[],
  totalHeight: number,
  band: LodBand = 'lodH',
): string[] {
  const body = extentY(json, [lodNodeName('body', band)]);
  const whole = extentY(json, compositionNodes(json, composition, band));
  if (!body || !whole)
    return [`${band}: the height of the body cannot be read (no position bounds)`];
  const bodySpan = body[1] - body[0];
  const wholeSpan = whole[1] - whole[0];
  if (!(bodySpan > 0 && wholeSpan > 0 && Number.isFinite(bodySpan / wholeSpan))) {
    return [`${band}: the body or the composition has no usable height`];
  }
  const bare = (bodySpan / wholeSpan) * totalHeight;
  const { target, tolerance } = BARE_HEIGHT;
  return Math.abs(bare - target) > tolerance
    ? [
        `${band}: the bare body is ${bare.toFixed(3)} m of a ${totalHeight} m composition, expected ${target} m +/- ${tolerance}`,
      ]
    : [];
}
