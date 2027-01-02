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
    layer.update({ bodies, groundAt: () => 2, profile: () => undefined });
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
    layer.update({ bodies: [], groundAt: () => 2, profile: () => undefined });
    expect(meshes.filter((x) => x.visible && x.count > 0)).toHaveLength(0);
    layer.dispose();
  });
});

// What the layer has uploaded, read back from the instance matrices and colours of its meshes.
const standingOf = (layer: PlaceholderCharacters) =>
  layer.object.children.find((m) => m.name === 'standing') as InstancedMesh;
const lyingOf = (layer: PlaceholderCharacters) =>
  layer.object.children.find((m) => m.name === 'lying') as InstancedMesh;
const uploaded = (mesh: InstancedMesh, i: number) => {
  const m = new Matrix4().fromArray(mesh.instanceMatrix.array, i * 16);
  const front = new Vector3(0, 0, -1).transformDirection(m);
  return { at: fromScene(pos(m)), front: fromScene(front) };
};
const bodyAt = (id: number, x: number, z: number, heading = 0, lying = false) => ({
  id,
  x,
  z,
  heading,
  lying,
});
const frameOf = (
  bodies: ReturnType<typeof bodyAt>[],
  groundAt: (x: number, z: number) => number = () => 2,
) => ({
  bodies,
  groundAt,
  profile: () => undefined,
});

describe('the upload path of the layer', () => {
  it('puts a body at the ground height under it: terrain on one side, a deck on the other', () => {
    const layer = new PlaceholderCharacters();
    const ground = (x: number) => (x >= 300 ? 2.5 : -1);
    layer.update(frameOf([bodyAt(1, 100, 50), bodyAt(2, 301, 50)], ground));
    const mesh = standingOf(layer);
    expect(uploaded(mesh, 0).at.y).toBeCloseTo(-1 + 0.6, 6);
    expect(uploaded(mesh, 1).at.y).toBeCloseTo(2.5 + 0.6, 6);
    layer.dispose();
  });

  it('turns every uploaded body to its own heading', () => {
    const layer = new PlaceholderCharacters();
    layer.update(frameOf([bodyAt(1, 10, 10, 0), bodyAt(2, 20, 10, 64), bodyAt(3, 30, 10, 128)]));
    const mesh = standingOf(layer);
    const [north, east, south] = [0, 1, 2].map((i) => uploaded(mesh, i).front);
    expect(north.z).toBeCloseTo(1, 6);
    expect(east.x).toBeCloseTo(1, 6);
    expect(south.z).toBeCloseTo(-1, 6);
    layer.dispose();
  });

  it('uploads every one of 150 bodies, in the matrices past the first capacity too', () => {
    const layer = new PlaceholderCharacters();
    const bodies = Array.from({ length: 150 }, (_, i) => bodyAt(i + 1, 10 + i, 20 + i));
    layer.update(frameOf(bodies));
    const mesh = standingOf(layer);
    expect(mesh.count).toBe(150);
    expect(mesh.instanceMatrix.array.length).toBeGreaterThanOrEqual(150 * 16);
    for (const i of [0, 63, 64, 100, 149]) {
      const { at } = uploaded(mesh, i);
      expect([at.x, at.z]).toEqual([10 + i, 20 + i]);
    }
    layer.dispose();
  });

  it('gives each body the colour of its own id', () => {
    const layer = new PlaceholderCharacters();
    layer.update(frameOf([bodyAt(3, 1, 1), bodyAt(8, 2, 2), bodyAt(21, 3, 3)]));
    const colours = standingOf(layer).instanceColor?.array as Float32Array;
    [3, 8, 21].forEach((id, i) => {
      const want = bodyColour(id);
      expect([colours[i * 3], colours[i * 3 + 1], colours[i * 3 + 2]]).toEqual([
        Math.fround(want.r),
        Math.fround(want.g),
        Math.fround(want.b),
      ]);
    });
    layer.dispose();
  });

  it('uploads again on every update: the versions of the matrices and colours rise', () => {
    const layer = new PlaceholderCharacters();
    layer.update(frameOf([bodyAt(1, 1, 1)]));
    const mesh = standingOf(layer);
    const before = [mesh.instanceMatrix.version, mesh.instanceColor?.version ?? -1];
    layer.update(frameOf([bodyAt(1, 2, 2)]));
    expect(mesh.instanceMatrix.version).toBeGreaterThan(before[0]);
    expect(mesh.instanceColor?.version ?? -1).toBeGreaterThan(before[1]);
    layer.dispose();
  });

  it('shows the meshes of a single body, standing or lying, and hides an empty one', () => {
    const layer = new PlaceholderCharacters();
    layer.update(frameOf([bodyAt(1, 1, 1)]));
    expect([standingOf(layer).visible, standingOf(layer).count]).toEqual([true, 1]);
    expect(lyingOf(layer).visible).toBe(false);
    layer.update(frameOf([bodyAt(1, 1, 1, 0, true)]));
    expect([lyingOf(layer).visible, lyingOf(layer).count]).toEqual([true, 1]);
    expect(standingOf(layer).visible).toBe(false);
    layer.dispose();
  });

  it.each([0, 1, 40, 1200])('draws %i bodies in at most two meshes, counts exact', (n) => {
    const layer = new PlaceholderCharacters();
    const bodies = Array.from({ length: n }, (_, i) => bodyAt(i + 1, i % 1000, 5, i, i % 5 === 0));
    layer.update(frameOf(bodies));
    const shown = (layer.object.children as InstancedMesh[]).filter((m) => m.visible);
    expect(shown.length).toBeLessThanOrEqual(2);
    expect(shown.reduce((sum, m) => sum + m.count, 0)).toBe(n);
    expect(lyingOf(layer).count).toBe(Math.ceil(n / 5));
    layer.dispose();
  });

  it('never culls its instances by the bounding sphere of the origin', () => {
    const layer = new PlaceholderCharacters();
    for (const mesh of layer.object.children) expect(mesh.frustumCulled).toBe(false);
    layer.dispose();
  });

  it('carries a visor on the front of the body, at scene -z', () => {
    const g = placeholderGeometry();
    const position = g.getAttribute('position');
    const colour = g.getAttribute('color');
    let dark = 0;
    let zSum = 0;
    for (let i = 0; i < position.count; i++) {
      if (colour.getX(i) < 0.3) {
        dark++;
        zSum += position.getZ(i);
      }
    }
    expect(dark).toBeGreaterThan(0);
    expect(zSum / dark).toBeLessThan(-0.2);
  });
});
