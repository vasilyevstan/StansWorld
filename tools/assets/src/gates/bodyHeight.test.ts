import { describe, expect, it } from 'vitest';
import type { GltfJson } from '../gltfJson';
import { BARE_HEIGHT, checkBodyHeight } from './bodyHeight';

/** A body 1.2 units tall under a dome that makes the whole 1.262 tall, in quantised-looking units. */
function pack(bodyTop = 1.2, domeTop = 1.262): GltfJson {
  const accessors = [
    { count: 3, min: [0, 0, 0], max: [1, bodyTop, 1] },
    { count: 3, min: [0, 0.9, 0], max: [1, domeTop, 1] },
  ] as never[];
  return {
    nodes: [
      { name: 'Parts', children: [1, 3] },
      { name: 'body', children: [2] },
      { name: 'body_lodH', mesh: 0, skin: 0 },
      { name: 'headwear_01_cosmonaut_dome', children: [4] },
      { name: 'headwear_01_cosmonaut_dome_lodH', mesh: 1, skin: 0 },
    ],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 } }] },
      { primitives: [{ attributes: { POSITION: 1 } }] },
    ],
    accessors,
  };
}
const composition = ['body', 'headwear_01_cosmonaut_dome'];

describe('bare body height', () => {
  it('accepts the recorded 1.200 m under a 1.262 m composition', () => {
    expect(BARE_HEIGHT.target).toBe(1.2);
    expect(checkBodyHeight(pack(), composition, 1.262)).toEqual([]);
  });

  it('fails a body that is too tall or too short against the composition', () => {
    expect(checkBodyHeight(pack(1.262, 1.262), composition, 1.262)).toEqual([
      'lodH: the bare body is 1.262 m of a 1.262 m composition, expected 1.2 m +/- 0.05',
    ]);
    expect(checkBodyHeight(pack(1.0, 1.262), composition, 1.262)).toHaveLength(1);
  });

  it('measures the composition of the band only', () => {
    const json = pack();
    json.accessors!.push({ count: 3, min: [0, 0, 0], max: [1, 5, 1] } as never);
    json.meshes!.push({ primitives: [{ attributes: { POSITION: 2 } }] });
    json.nodes!.push({ name: 'headwear_01_cosmonaut_dome__rim_lod0', mesh: 2, skin: 0 });
    json.nodes![3].children!.push(5);
    expect(checkBodyHeight(json, composition, 1.262)).toEqual([]);
  });

  it('fails when a position accessor has no bounds', () => {
    const json = pack();
    delete (json.accessors![0] as { min?: number[] }).min;
    expect(checkBodyHeight(json, composition, 1.262)).toEqual([
      'lodH: the height of the body cannot be read (no position bounds)',
    ]);
  });

  it('takes the top of the whole body, not of its last primitive', () => {
    const json = pack();
    json.accessors!.push({ count: 3, min: [0, 0, 0], max: [1, 0.3, 1] } as never);
    json.meshes![0].primitives.push({ attributes: { POSITION: 2 } });
    expect(checkBodyHeight(json, composition, 1.262)).toEqual([]);
  });

  it('counts a detail of the band that makes the composition taller', () => {
    const json = pack();
    json.accessors!.push({ count: 3, min: [0, 0, 0], max: [1, 1.6, 1] } as never);
    json.meshes!.push({ primitives: [{ attributes: { POSITION: 2 } }] });
    json.nodes!.push({ name: 'headwear_01_cosmonaut_dome__rim_lodH', mesh: 2, skin: 0 });
    json.nodes![3].children!.push(5);
    expect(checkBodyHeight(json, composition, 1.262)).toEqual([
      'lodH: the bare body is 0.946 m of a 1.262 m composition, expected 1.2 m +/- 0.05',
    ]);
  });

  it('fails a composition without height instead of dividing by zero', () => {
    const flat = pack(0, 0);
    (flat.accessors![1] as unknown as { min: number[] }).min[1] = 0;
    expect(checkBodyHeight(flat, composition, 1.262)).toEqual([
      'lodH: the body or the composition has no usable height',
    ]);
    const nan = pack();
    (nan.accessors![0] as unknown as { max: number[] }).max[1] = Number.NaN;
    expect(checkBodyHeight(nan, composition, 1.262)).toEqual([
      'lodH: the body or the composition has no usable height',
    ]);
  });
});
