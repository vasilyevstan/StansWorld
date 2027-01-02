import { Box3, type Color, type MeshLambertMaterial, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { buildScenery, propsGeometry } from './scenery';
import { SKY_HEX, WATER_LEVEL_M } from './constants';
import type { BoxProp, CylinderProp, Prop } from '../world/props';
import { fixtureProps } from '../world/props';

function vertices(props: Prop[]): Vector3[] {
  const g = propsGeometry(props);
  if (!g) return [];
  const p = g.getAttribute('position');
  return Array.from({ length: p.count }, (_, i) => new Vector3().fromBufferAttribute(p, i));
}

function boundsOf(points: Vector3[]) {
  const min = new Vector3(Infinity, Infinity, Infinity);
  const max = new Vector3(-Infinity, -Infinity, -Infinity);
  for (const p of points) {
    min.min(p);
    max.max(p);
  }
  return { min, max };
}

describe('props geometry', () => {
  it('uploads the fixture wall and capsule where the obstacle list has them', () => {
    const [wall, capsule] = fixtureProps() as [BoxProp, CylinderProp];
    const w = boundsOf(vertices([wall]));
    expect(w.min.x).toBeCloseTo(wall.centreX - wall.halfX, 5);
    expect(w.max.x).toBeCloseTo(wall.centreX + wall.halfX, 5);
    // Scene z is minus world z.
    expect(w.min.z).toBeCloseTo(-(wall.centreZ + wall.halfZ), 5);
    expect(w.max.z).toBeCloseTo(-(wall.centreZ - wall.halfZ), 5);
    expect(w.min.y).toBeCloseTo(wall.y0, 5);
    expect(w.max.y).toBeCloseTo(wall.y1, 5);
    const c = boundsOf(vertices([capsule]));
    expect(c.min.x).toBeCloseTo(capsule.x - capsule.radius, 2);
    expect(c.max.x).toBeCloseTo(capsule.x + capsule.radius, 2);
    expect(c.min.z).toBeCloseTo(-capsule.z - capsule.radius, 2);
    expect(c.max.y).toBeCloseTo(capsule.y1, 5);
    expect(c.min.y).toBeCloseTo(capsule.y0, 5);
  });

  it('turns a box by its yaw in the deck convention', () => {
    const deck: BoxProp = {
      kind: 'box',
      role: 'deck',
      centreX: 300,
      centreZ: 492,
      halfX: 2.5,
      halfZ: 20,
      yaw: 0.6,
      y0: 2.2,
      y1: 2.5,
    };
    const points = vertices([deck]);
    const cos = Math.cos(deck.yaw);
    const sin = Math.sin(deck.yaw);
    for (const [lx, lz] of [
      [2.5, 20],
      [-2.5, 20],
      [2.5, -20],
      [-2.5, -20],
    ]) {
      // Inverse of the deck's own `lx = dx cos + dz sin, lz = -dx sin + dz cos`.
      const x = deck.centreX + lx * cos - lz * sin;
      const z = deck.centreZ + lx * sin + lz * cos;
      const near = points.some(
        (p) => Math.hypot(p.x - x, p.z + z) < 1e-4 && Math.abs(p.y - 2.5) < 1e-4,
      );
      expect(near).toBe(true);
    }
  });

  it('winds every face of the fixture outward', () => {
    for (const prop of fixtureProps()) {
      const g = propsGeometry([prop]);
      if (!g) throw new Error('no geometry');
      const p = g.getAttribute('position');
      const centre = new Vector3();
      const { min, max } = boundsOf(vertices([prop]));
      centre.copy(min).add(max).multiplyScalar(0.5);
      const a = new Vector3();
      const b = new Vector3();
      const c = new Vector3();
      for (let t = 0; t < p.count; t += 3) {
        a.fromBufferAttribute(p, t);
        b.fromBufferAttribute(p, t + 1);
        c.fromBufferAttribute(p, t + 2);
        const normal = b.clone().sub(a).cross(c.clone().sub(a));
        const middle = a.clone().add(b).add(c).divideScalar(3).sub(centre);
        // Boxes and cylinders are convex and centred, so an outward face points away from the centre.
        expect(normal.dot(middle)).toBeGreaterThan(0);
      }
    }
  });

  it('is one geometry for all of them, and none for no props', () => {
    expect(propsGeometry([])).toBeUndefined();
    const g = propsGeometry(fixtureProps());
    expect(g?.getAttribute('color')).toBeDefined();
    expect(g?.getIndex()).toBeNull();
  });
});

describe('the scenery', () => {
  it('has the sea at level 0 over the whole world, drawn without writing depth', () => {
    const { water, scene, dispose } = buildScenery(fixtureProps());
    const material = water.material as MeshLambertMaterial;
    expect(water.position.y).toBe(WATER_LEVEL_M);
    expect(material.transparent).toBe(true);
    expect(material.depthWrite).toBe(false);
    const box = new Box3().setFromObject(water);
    // world x 0..1024 is scene x 0..1024, world z 0..1024 is scene z -1024..0
    expect(box.min.x).toBeLessThan(0);
    expect(box.max.x).toBeGreaterThan(1024);
    expect(box.min.z).toBeLessThan(-1024);
    expect(box.max.z).toBeGreaterThan(0);
    expect((scene.background as Color).getHex()).toBe(SKY_HEX);
    dispose();
  });
});
