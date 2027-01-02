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

// A terrain whose sample value is its height in metres (min 0, max 65535 over the whole range).
function synthetic(height: (ix: number, iz: number) => number) {
  const size = 513;
  const samples = new Uint16Array(size * size);
  for (let iz = 0; iz < size; iz++)
    for (let ix = 0; ix < size; ix++) samples[iz * size + ix] = height(ix, iz);
  return { width: size, height: size, minY: 0, maxY: 65535, samples };
}

describe('terrain normals and bounds', () => {
  it('agrees on the Z normal of the vertices two chunks share, in both directions', () => {
    const wavy = synthetic((ix, iz) => 100 + ix * 0.5 + Math.round(8 * Math.sin(iz / 7)));
    const last = CHUNK_VERTS - 1;
    for (const [lo, hi] of [
      [
        [2, 2],
        [2, 3],
      ],
      [
        [2, 3],
        [2, 2],
      ],
    ] as const) {
      const a = buildChunkGeometry(wavy, lo[0], lo[1]).getAttribute('normal');
      const b = buildChunkGeometry(wavy, hi[0], hi[1]).getAttribute('normal');
      const [from, to] = hi[1] > lo[1] ? [last, 0] : [0, last];
      for (let i = 0; i < CHUNK_VERTS; i++) {
        for (const k of [0, 1, 2]) {
          const va = from * CHUNK_VERTS + i;
          const vb = to * CHUNK_VERTS + i;
          const get = (n: typeof a, v: number) => [n.getX(v), n.getY(v), n.getZ(v)][k];
          expect(get(a, va), `row ${from}/${to} column ${i} component ${k}`).toBeCloseTo(
            get(b, vb),
            6,
          );
        }
      }
    }
  });

  it('agrees on the X normal of the vertices two chunks share, first and last column', () => {
    const wavy = synthetic((ix, iz) => 100 + iz * 0.5 + Math.round(8 * Math.sin(ix / 7)));
    const left = buildChunkGeometry(wavy, 2, 2).getAttribute('normal');
    const right = buildChunkGeometry(wavy, 3, 2).getAttribute('normal');
    for (let j = 0; j < CHUNK_VERTS; j++) {
      const a = j * CHUNK_VERTS + CHUNK_VERTS - 1;
      const b = j * CHUNK_VERTS;
      const got = [left.getX(a), left.getY(a), left.getZ(a)];
      const want = [right.getX(b), right.getY(b), right.getZ(b)];
      got.forEach((g, k) => expect(g, `row ${j} component ${k}`).toBeCloseTo(want[k], 6));
    }
  });

  it('tilts the normal against the slope along x, with the scene x unchanged', () => {
    // 0.5 m per 1 m of x: 1 m of height per 2 m sample.
    const ramp = synthetic((ix) => 100 + ix);
    const n = buildChunkGeometry(ramp, 3, 3).getAttribute('normal');
    const v = 5 * CHUNK_VERTS + 5;
    const len = Math.hypot(0.5, 1);
    expect(n.getX(v)).toBeCloseTo(-0.5 / len, 6);
    expect(n.getY(v)).toBeCloseTo(1 / len, 6);
    expect(n.getZ(v)).toBeCloseTo(0, 6);
  });

  it('tilts the normal against the slope along z into scene -z', () => {
    const ramp = synthetic((_ix, iz) => 100 + iz);
    const n = buildChunkGeometry(ramp, 3, 3).getAttribute('normal');
    const v = 5 * CHUNK_VERTS + 5;
    // the height rises with world z, which is scene -z: the normal leans to scene +z
    expect(n.getZ(v)).toBeCloseTo(0.5 / Math.hypot(0.5, 1), 6);
  });

  it('paints a steep slope as rock in the uploaded vertex colours', () => {
    const steep = synthetic((ix) => 100 + ix * 4);
    const flat = synthetic(() => 100);
    const colour = (t: typeof steep) =>
      buildChunkGeometry(t, 3, 3)
        .getAttribute('color')
        .array.slice(3 * (5 * CHUNK_VERTS + 5), 3 * (5 * CHUNK_VERTS + 5) + 3);
    const rock = terrainColour(100, 0.1);
    const grass = terrainColour(100, 1);
    expect(Array.from(colour(steep))).toEqual([rock.r, rock.g, rock.b].map(Math.fround));
    expect(Array.from(colour(flat))).toEqual([grass.r, grass.g, grass.b].map(Math.fround));
  });

  it('keeps every uploaded vertex inside the bounding box and the bounding sphere', () => {
    for (const [cx, cz] of [
      [1, 7],
      [4, 4],
      [7, 1],
    ] as const) {
      const { g, position } = attributes(cx, cz);
      const box = g.boundingBox as Box3;
      const sphere = g.boundingSphere as { center: Vector3; radius: number };
      const p = new Vector3();
      for (let i = 0; i < position.length; i += 3) {
        p.fromArray(position, i);
        expect(box.containsPoint(p), `chunk ${cx},${cz} vertex ${i / 3}`).toBe(true);
        expect(
          p.distanceTo(sphere.center),
          `chunk ${cx},${cz} vertex ${i / 3}`,
        ).toBeLessThanOrEqual(sphere.radius + 1e-4);
      }
    }
  });
});

// A camera at `distance` metres from the chunk's box, on the given side, looking at the chunk.
function viewing(cx: number, cz: number, side: 'east' | 'north' | 'south', distance: number) {
  const box = buildChunkGeometry(terrain, cx, cz).boundingBox as Box3;
  const mid = box.getCenter(new Vector3());
  const eye = mid.clone();
  eye.y = box.min.y;
  if (side === 'east') eye.x = box.max.x + distance;
  // scene z is minus world z: "north" is towards world +z, scene -z
  if (side === 'north') eye.z = box.min.z - distance;
  if (side === 'south') eye.z = box.max.z + distance;
  const camera = new PerspectiveCamera(60, 1.6, 0.1, 360);
  camera.position.copy(eye);
  camera.lookAt(mid);
  return camera;
}

describe('the draw range of a chunk', () => {
  it('drops a built chunk just past 320 m of its box and shows it just inside', () => {
    for (const side of ['east', 'north', 'south'] as const) {
      const layer = new ChunkedTerrain(terrain);
      layer.update(viewing(4, 4, side, 100));
      const mesh = layer.chunk(4, 4);
      expect(mesh?.visible, `${side} at 100 m`).toBe(true);
      layer.update(viewing(4, 4, side, 319));
      expect(mesh?.visible, `${side} at 319 m`).toBe(true);
      layer.update(viewing(4, 4, side, 321));
      expect(mesh?.visible, `${side} at 321 m`).toBe(false);
      layer.update(viewing(4, 4, side, 319));
      expect(mesh?.visible, `${side} at 319 m again`).toBe(true);
      layer.dispose();
    }
  });

  it('builds a chunk that was never seen by the range of its loose box, on each side', () => {
    for (const side of ['east', 'north', 'south'] as const) {
      const near = new ChunkedTerrain(terrain);
      near.update(viewing(4, 4, side, 319));
      expect(near.chunk(4, 4), `${side} at 319 m`).toBeDefined();
      near.dispose();
      const far = new ChunkedTerrain(terrain);
      far.update(viewing(4, 4, side, 321));
      expect(far.chunk(4, 4), `${side} at 321 m`).toBeUndefined();
      far.dispose();
    }
  });

  it('measures the unbuilt box with the whole terrain height: a camera far above still builds', () => {
    const tall = synthetic((ix) => (ix < 200 ? 100 : 1000));
    const layer = new ChunkedTerrain(tall);
    const camera = new PerspectiveCamera(60, 1.6, 0.1, 360);
    camera.position.set(288, 5000, -288);
    camera.lookAt(288, 0, -288);
    layer.update(camera);
    expect(layer.chunk(4, 4)).toBeDefined();
    layer.dispose();
  });
});
