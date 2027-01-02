import { Box3, Frustum, Matrix4, PerspectiveCamera, Vector3 } from 'three';
import { createTestWorld, heightAt, loadWorld, TERRAIN_SPACING_M } from '@stansworld/world';
import { describe, expect, it } from 'vitest';
import { CHUNK_M, CHUNK_VERTS } from './constants';
import { ChunkedTerrain, buildChunkGeometry, chunkSelection, terrainColour } from './terrain';
import { toScene } from './space';

const world = loadWorld(createTestWorld('a'));
const terrain = world.terrain;

// Reads from what would be uploaded: the geometry's own attribute arrays.
function attributes(cx: number, cz: number) {
  const g = buildChunkGeometry(terrain, cx, cz);
  return {
    g,
    position: g.getAttribute('position').array as Float32Array,
    normal: g.getAttribute('normal').array as Float32Array,
    index: g.getIndex()?.array as Uint16Array,
  };
}

describe('terrain chunk geometry', () => {
  it('has 33 x 33 vertices and 2,048 triangles', () => {
    const { g, index } = attributes(3, 3);
    expect(g.getAttribute('position').count).toBe(CHUNK_VERTS * CHUNK_VERTS);
    expect(index.length / 3).toBe(2048);
  });

  it('puts every vertex at the height of the terrain, in scene coordinates', () => {
    // The shore chunk has slopes, the flat one has none; take both.
    for (const [cx, cz] of [
      [1, 7],
      [4, 4],
    ] as const) {
      const { position } = attributes(cx, cz);
      let worst = 0;
      for (let j = 0; j < CHUNK_VERTS; j++) {
        for (let i = 0; i < CHUNK_VERTS; i++) {
          const x = cx * CHUNK_M + i * TERRAIN_SPACING_M;
          const z = cz * CHUNK_M + j * TERRAIN_SPACING_M;
          const o = (j * CHUNK_VERTS + i) * 3;
          expect(position[o]).toBeCloseTo(x, 4);
          expect(position[o + 2]).toBeCloseTo(-z, 4);
          worst = Math.max(worst, Math.abs(position[o + 1] - heightAt(terrain, x, z)));
        }
      }
      expect(worst).toBeLessThan(1e-4);
    }
  });

  it('winds every triangle so it faces up (outward) in the scene', () => {
    const { position, index } = attributes(1, 7);
    const a = new Vector3();
    const b = new Vector3();
    const c = new Vector3();
    for (let t = 0; t < index.length; t += 3) {
      a.fromArray(position, index[t] * 3);
      b.fromArray(position, index[t + 1] * 3);
      c.fromArray(position, index[t + 2] * 3);
      const n = b.clone().sub(a).cross(c.clone().sub(a));
      expect(n.y).toBeGreaterThan(0);
    }
  });

  it('has unit normals that lean away from the slope', () => {
    // On the shore the ground falls towards +z (into the water): the normal leans to +z in the
    // world, which is scene -z.
    const { position, normal } = attributes(7, 7);
    let leaning = 0;
    for (let v = 0; v < normal.length / 3; v++) {
      const len = Math.hypot(normal[v * 3], normal[v * 3 + 1], normal[v * 3 + 2]);
      expect(len).toBeCloseTo(1, 5);
      const z = -position[v * 3 + 2];
      if (z > 481 && z < 489) {
        expect(normal[v * 3 + 2]).toBeLessThan(0);
        leaning++;
      }
    }
    expect(leaning).toBeGreaterThan(0);
  });

  it('agrees with its neighbour on the border: same position and normal', () => {
    const left = attributes(2, 2);
    const right = attributes(3, 2);
    for (let j = 0; j < CHUNK_VERTS; j++) {
      const l = (j * CHUNK_VERTS + (CHUNK_VERTS - 1)) * 3;
      const r = j * CHUNK_VERTS * 3;
      for (let k = 0; k < 3; k++) {
        expect(left.position[l + k]).toBeCloseTo(right.position[r + k], 5);
        expect(left.normal[l + k]).toBeCloseTo(right.normal[r + k], 6);
      }
    }
  });

  it('stays within a bounded distance of the bilinear surface between vertices', () => {
    const { position, index } = attributes(7, 7);
    const a = new Vector3();
    const b = new Vector3();
    const c = new Vector3();
    let worst = 0;
    for (let t = 0; t < index.length; t += 3) {
      a.fromArray(position, index[t] * 3);
      b.fromArray(position, index[t + 1] * 3);
      c.fromArray(position, index[t + 2] * 3);
      const mid = a.clone().add(b).add(c).divideScalar(3);
      worst = Math.max(worst, Math.abs(mid.y - heightAt(terrain, mid.x, -mid.z)));
    }
    // The shore slopes at 0.5 over 2 m cells: a bilinear cell differs from a triangle by at most
    // a quarter of its twist, and the fixture's surface has little.
    expect(worst).toBeLessThan(0.3);
  });

  it('computes bounds from the vertices', () => {
    const { g, position } = attributes(7, 7);
    let min = Infinity;
    let max = -Infinity;
    for (let v = 1; v < position.length; v += 3) {
      min = Math.min(min, position[v]);
      max = Math.max(max, position[v]);
    }
    expect(g.boundingBox?.min.y).toBeCloseTo(min, 6);
    expect(g.boundingBox?.max.y).toBeCloseTo(max, 6);
  });
});

describe('terrain colours', () => {
  it('is rock on steep slopes, grass above the shore, sand at it, a darker bed below', () => {
    const rock = terrainColour(5, 0.5);
    const grass = terrainColour(2, 1);
    const sand = terrainColour(0.2, 1);
    const shallow = terrainColour(-0.5, 1);
    const deep = terrainColour(-3, 1);
    expect(grass.g).toBeGreaterThan(grass.r);
    expect(grass.g).toBeGreaterThan(grass.b);
    expect(sand.r).toBeGreaterThan(sand.b);
    expect(rock.equals(grass)).toBe(false);
    expect(deep.r + deep.g + deep.b).toBeLessThan(shallow.r + shallow.g + shallow.b);
  });
});

function frustumOf(camera: PerspectiveCamera): Frustum {
  camera.updateMatrixWorld(true);
  return new Frustum().setFromProjectionMatrix(
    new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  );
}

describe('chunk selection', () => {
  const camera = new PerspectiveCamera(60, 1.6, 0.1, 360);
  toScene(100, 5, 100, camera.position);
  camera.lookAt(toScene(100, 5, 200));
  const frustum = frustumOf(camera);
  const box = (cx: number, cz: number): Box3 =>
    new Box3(
      new Vector3(cx * CHUNK_M, -3, -(cz + 1) * CHUNK_M),
      new Vector3((cx + 1) * CHUNK_M, 3, -cz * CHUNK_M),
    );

  it('keeps a chunk in front and in range, and drops each failure separately', () => {
    const ahead = chunkSelection(box(1, 2), frustum, camera.position);
    expect(ahead).toEqual({ inRange: true, inFrustum: true });
    const behind = chunkSelection(box(1, 0), frustum, camera.position);
    expect(behind.inFrustum).toBe(false);
    const far = chunkSelection(box(1, 7), frustum, camera.position);
    expect(far.inRange).toBe(false);
    expect(far.inFrustum).toBe(true);
  });

  it('draws only the chunks that pass both, and builds only those', () => {
    const layer = new ChunkedTerrain(terrain);
    const { drawn, built } = layer.update(camera);
    expect(drawn).toBeGreaterThan(0);
    expect(built).toBe(layer.built);
    expect(layer.built).toBeLessThan(40);
    expect(layer.chunk(1, 2)?.visible).toBe(true);
    expect(layer.chunk(15, 15)).toBeUndefined();
    const visible = layer.object.children.filter((o) => o.visible).length;
    expect(visible).toBe(drawn);
    layer.dispose();
  });

  it('hides chunks the camera has turned away from, and keeps them built', () => {
    const layer = new ChunkedTerrain(terrain);
    layer.update(camera);
    const turned = new PerspectiveCamera(60, 1.6, 0.1, 360);
    turned.position.copy(camera.position);
    turned.lookAt(toScene(100, 5, 0));
    layer.update(turned);
    expect(layer.chunk(1, 2)?.visible).toBe(false);
    layer.dispose();
  });
});
