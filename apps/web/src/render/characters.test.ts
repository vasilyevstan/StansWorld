import { Matrix4, Vector3, type InstancedMesh } from 'three';
import { describe, expect, it } from 'vitest';
import { PlaceholderCharacters, bodyColour, bodyMatrix, placeholderGeometry } from './characters';
import { CHARACTER_HEIGHT_M } from './constants';
import { fromScene } from './space';

const pos = (m: Matrix4) => new Vector3().setFromMatrixPosition(m);

describe('body matrices', () => {
  it('stands half a body above the ground, at the scene position', () => {
    const m = bodyMatrix({ id: 1, x: 100, z: 300, heading: 0, lying: false }, 2.5);
    expect(fromScene(pos(m))).toEqual({ x: 100, y: 2.5 + CHARACTER_HEIGHT_M / 2, z: 300 });
  });

  it('follows a deck top rather than the terrain, as given', () => {
    const onDeck = bodyMatrix({ id: 1, x: 300, z: 492, heading: 0, lying: false }, 2.5);
    const onSand = bodyMatrix({ id: 1, x: 300, z: 492, heading: 0, lying: false }, -1);
    expect(pos(onDeck).y - pos(onSand).y).toBeCloseTo(3.5, 9);
  });

  it('lies on its side a radius above the ground', () => {
    const m = bodyMatrix({ id: 1, x: 100, z: 300, heading: 0, lying: true }, 2);
    expect(pos(m).y).toBeCloseTo(2.3, 9);
    // The body's long axis (its local y) is horizontal.
    const up = new Vector3(0, 1, 0).transformDirection(m);
    expect(Math.abs(up.y)).toBeLessThan(1e-9);
  });

  it('turns the visor to the heading: 64 steps faces +x in the world', () => {
    const m = bodyMatrix({ id: 1, x: 0, z: 0, heading: 64, lying: false }, 0);
    const front = fromScene(new Vector3(0, 0, -1).transformDirection(m));
    expect(front.x).toBeCloseTo(1, 9);
    expect(front.z).toBeCloseTo(0, 9);
    const north = bodyMatrix({ id: 1, x: 0, z: 0, heading: 0, lying: false }, 0);
    expect(fromScene(new Vector3(0, 0, -1).transformDirection(north)).z).toBeCloseTo(1, 9);
  });
});

describe('body colours', () => {
  it('differs between neighbouring ids and is never a green', () => {
    expect(bodyColour(1).equals(bodyColour(2))).toBe(false);
    for (let id = 1; id < 200; id++) {
      const hsl = { h: 0, s: 0, l: 0 };
      bodyColour(id).getHSL(hsl);
      expect(hsl.h < 0.22 || hsl.h > 0.45).toBe(true);
    }
  });
});

describe('the placeholder', () => {
  it('is 1.2 m tall, 0.6 m across, with a colour for every vertex', () => {
    const g = placeholderGeometry();
    const box = g.boundingBox;
    expect(box?.max.y).toBeCloseTo(0.6, 5);
    expect(box?.min.y).toBeCloseTo(-0.6, 5);
    expect(box!.max.x - box!.min.x).toBeCloseTo(0.6, 2);
    expect(g.getAttribute('color').count).toBe(g.getAttribute('position').count);
  });

  it('draws any number of bodies in two meshes, growing past its first capacity', () => {
    const layer = new PlaceholderCharacters();
    const bodies = Array.from({ length: 150 }, (_, i) => ({
      id: i + 1,
      x: 10 + i,
      z: 20,
      heading: i,
      lying: i % 3 === 0,
    }));
    layer.update({ bodies, groundAt: () => 2 });
    const meshes = layer.object.children as InstancedMesh[];
    const shown = meshes.filter((m) => m.visible && m.count > 0);
    expect(shown).toHaveLength(2);
    expect(meshes.reduce((n, m) => n + m.count, 0)).toBe(150);
    const lying = meshes.find((m) => m.name === 'lying');
    expect(lying?.count).toBe(50);
    const m = new Matrix4();
    lying?.getMatrixAt(1, m);
    // Instance 1 of the lying ones is body index 3.
    expect(fromScene(pos(m)).x).toBe(13);
    expect(pos(m).y).toBeCloseTo(2.3, 6);
    layer.update({ bodies: [], groundAt: () => 2 });
    expect(meshes.filter((x) => x.visible && x.count > 0)).toHaveLength(0);
    layer.dispose();
  });
});
