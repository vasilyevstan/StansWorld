import { Matrix4 } from 'three';
import { describe, expect, it } from 'vitest';
import { SLEEP_BAND_SPECS } from '@stansworld/characters';
import { SleepBandLayer } from './sleepBandLayer';

const spec = SLEEP_BAND_SPECS[1];
const identity = new Matrix4().toArray();

describe('SleepBandLayer', () => {
  it('draws the whole crowd in one InstancedMesh per copy, with one shared material and mask', () => {
    const two = { ...spec, copies: [{ centreDeg: 90 }, { centreDeg: 201 }] };
    const layer = new SleepBandLayer(two);
    layer.setInstances([...identity, ...identity, ...identity]);
    expect(layer.meshes).toHaveLength(2);
    expect(layer.count).toBe(3);
    for (const mesh of layer.meshes) {
      expect(mesh.count).toBe(3);
      expect(mesh.material).toBe(layer.material);
      expect(mesh.castShadow).toBe(false);
      expect(mesh.receiveShadow).toBe(false);
      expect(mesh.frustumCulled).toBe(false);
    }
    expect(layer.meshes[0].geometry).not.toBe(layer.meshes[1].geometry);
    expect(layer.material.map).toBe(layer.mask);
    expect(layer.object.children).toHaveLength(2);
    layer.dispose();
  });

  it('puts each instance matrix where it was given, and draws none for an empty list', () => {
    const layer = new SleepBandLayer(spec);
    const moved = new Matrix4().makeTranslation(1, 2, 3).toArray();
    layer.setInstances(moved);
    const read = new Matrix4().fromArray(
      layer.meshes[0].instanceMatrix.array as unknown as number[],
    );
    expect(read.elements.slice(12, 15)).toEqual([1, 2, 3]);
    layer.setInstances([]);
    expect(layer.count).toBe(0);
    expect(layer.meshes[0].count).toBe(0);
    layer.dispose();
  });

  it('draws up to its capacity and counts the rest as dropped', () => {
    const layer = new SleepBandLayer(spec, { capacity: 2 });
    layer.setInstances([...identity, ...identity, ...identity, ...identity]);
    expect(layer.count).toBe(2);
    expect(layer.dropped).toBe(2);
    layer.setInstances(identity);
    expect(layer.dropped).toBe(0);
    layer.dispose();
  });

  it('rejects a matrix list that is not whole matrices', () => {
    const layer = new SleepBandLayer(spec);
    expect(() => layer.setInstances([1, 2, 3])).toThrow(/16/);
    layer.dispose();
  });

  it('takes the night and the flat pass into the shared material', () => {
    const layer = new SleepBandLayer(spec);
    const uniforms = () =>
      (layer.material as unknown as { userData: { uniforms: Record<string, { value: number }> } })
        .userData.uniforms;
    layer.setNight(0.25);
    layer.setFlat(true);
    expect(uniforms().uNight.value).toBe(0.25);
    expect(uniforms().uFlat.value).toBe(1);
    layer.setNight(5);
    expect(uniforms().uNight.value).toBe(1);
    layer.setNight(-5);
    expect(uniforms().uNight.value).toBe(0);
    layer.setFlat(false);
    expect(uniforms().uFlat.value).toBe(0);
    layer.dispose();
  });

  it('releases geometry, material and mask once, and is idempotent', () => {
    const layer = new SleepBandLayer(spec);
    const released: string[] = [];
    layer.meshes[0].geometry.addEventListener('dispose', () => released.push('geometry'));
    layer.material.addEventListener('dispose', () => released.push('material'));
    layer.mask.addEventListener('dispose', () => released.push('mask'));
    layer.dispose();
    layer.dispose();
    expect(released.sort()).toEqual(['geometry', 'mask', 'material']);
    expect(layer.object.parent).toBeNull();
    expect(() => layer.setInstances(identity)).toThrow(/disposed/);
  });

  it('is total: a throwing release does not stop the others, the first error is thrown, a second call is quiet', () => {
    const layer = new SleepBandLayer(spec);
    const boom = new Error('boom');
    let materialReleased = false;
    let maskReleased = false;
    layer.meshes[0].geometry.addEventListener('dispose', () => {
      throw boom;
    });
    layer.material.addEventListener('dispose', () => {
      materialReleased = true;
      throw new Error('second');
    });
    layer.mask.addEventListener('dispose', () => {
      maskReleased = true;
    });
    expect(() => layer.dispose()).toThrow(boom);
    expect(materialReleased && maskReleased).toBe(true);
    expect(() => layer.dispose()).not.toThrow();
  });

  it('is idempotent from its first instruction: a release that disposes again does not run twice', () => {
    const layer = new SleepBandLayer(spec);
    let runs = 0;
    layer.meshes[0].geometry.addEventListener('dispose', () => {
      runs++;
      layer.dispose();
    });
    layer.dispose();
    expect(runs).toBe(1);
  });
});
