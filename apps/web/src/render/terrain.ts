import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Color,
  Frustum,
  Group,
  Material,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  PerspectiveCamera,
  Vector3,
} from 'three';
import { TERRAIN_SPACING_M, heightAt, type TerrainData } from '@stansworld/world';
import { CHUNKS_PER_SIDE, CHUNK_M, CHUNK_VERTS, DRAW_RANGE_M, WATER_LEVEL_M } from './constants';
import { toScene } from './space';

const SPACING = TERRAIN_SPACING_M;
const CELLS = CHUNK_VERTS - 1;
const scratchPoint = new Vector3();

const GRASS = new Color(0x5d8a3c);
const SAND = new Color(0xc9b27a);
const BED_SHALLOW = new Color(0x7a6a4a);
const BED_DEEP = new Color(0x3a4a52);
const ROCK = new Color(0x77736b);

// Vertex colour from height and slope: rock where steep, grass above the shore, sand in the band
// around the water line, and a bed that darkens with depth below it.
export function terrainColour(y: number, normalY: number, waterLevel = WATER_LEVEL_M): Color {
  if (normalY < 0.75) return ROCK.clone();
  if (y > waterLevel + 0.7) return GRASS.clone();
  if (y > waterLevel - 0.3) return SAND.clone();
  const depth = Math.min(1, (waterLevel - 0.3 - y) / 2.7);
  return BED_SHALLOW.clone().lerp(BED_DEEP, depth);
}

// The geometry of chunk (cx, cz): 33 x 33 vertices at the 2 m spacing, 2,048 triangles, in scene
// coordinates (x, height, -z). Heights are `heightAt`'s; normals are central differences of it, so
// two chunks agree on the vertices of their shared border. Each cell is two triangles, (a, b, c)
// and (b, d, c) with a at the cell's low x and z, wound so the face looks up in the scene.
export function buildChunkGeometry(terrain: TerrainData, cx: number, cz: number): BufferGeometry {
  const count = CHUNK_VERTS * CHUNK_VERTS;
  const position = new Float32Array(count * 3);
  const normal = new Float32Array(count * 3);
  const colour = new Float32Array(count * 3);
  for (let j = 0; j < CHUNK_VERTS; j++) {
    for (let i = 0; i < CHUNK_VERTS; i++) {
      const x = cx * CHUNK_M + i * SPACING;
      const z = cz * CHUNK_M + j * SPACING;
      const h = heightAt(terrain, x, z);
      const dhdx =
        (heightAt(terrain, x + SPACING, z) - heightAt(terrain, x - SPACING, z)) / (2 * SPACING);
      const dhdz =
        (heightAt(terrain, x, z + SPACING) - heightAt(terrain, x, z - SPACING)) / (2 * SPACING);
      // At the world's edge the samples clamp, which halves that one-sided slope; the edge is
      // water in the real world and the fixture's flat there.
      const len = Math.hypot(dhdx, 1, dhdz);
      const o = (j * CHUNK_VERTS + i) * 3;
      const at = toScene(x, h, z, scratchPoint);
      position[o] = at.x;
      position[o + 1] = at.y;
      position[o + 2] = at.z;
      normal[o] = -dhdx / len;
      normal[o + 1] = 1 / len;
      normal[o + 2] = dhdz / len;
      const c = terrainColour(h, 1 / len);
      colour[o] = c.r;
      colour[o + 1] = c.g;
      colour[o + 2] = c.b;
    }
  }
  const index = new Uint16Array(CELLS * CELLS * 6);
  let k = 0;
  for (let j = 0; j < CELLS; j++) {
    for (let i = 0; i < CELLS; i++) {
      const a = j * CHUNK_VERTS + i;
      const b = a + 1;
      const c = a + CHUNK_VERTS;
      const d = c + 1;
      index[k++] = a;
      index[k++] = b;
      index[k++] = c;
      index[k++] = b;
      index[k++] = d;
      index[k++] = c;
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(position, 3));
  geometry.setAttribute('normal', new BufferAttribute(normal, 3));
  geometry.setAttribute('color', new BufferAttribute(colour, 3));
  geometry.setIndex(new BufferAttribute(index, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

export const chunkIndex = (cx: number, cz: number): number => cz * CHUNKS_PER_SIDE + cx;

export interface ChunkSelection {
  // Chunks that pass both tests, and the tests on their own.
  inRange: boolean;
  inFrustum: boolean;
}

// A chunk is drawn when its bounds are inside the frustum and within the draw range of the camera.
export function chunkSelection(
  bounds: Box3,
  frustum: Frustum,
  cameraPosition: Vector3,
  range = DRAW_RANGE_M,
): ChunkSelection {
  return {
    inRange: bounds.distanceToPoint(cameraPosition) <= range,
    inFrustum: frustum.intersectsBox(bounds),
  };
}

export interface TerrainLayer {
  readonly object: Group;
  // Shows the chunks that are drawn from this camera and builds the ones it needs for the first
  // time; returns how many are drawn.
  update(camera: PerspectiveCamera): { drawn: number; built: number };
  dispose(): void;
}

export class ChunkedTerrain implements TerrainLayer {
  readonly object = new Group();
  private readonly chunks = new Map<number, Mesh>();
  private readonly material: Material = new MeshLambertMaterial({ vertexColors: true });
  private readonly frustum = new Frustum();
  private readonly matrix = new Matrix4();

  constructor(private readonly terrain: TerrainData) {}

  chunk(cx: number, cz: number): Mesh | undefined {
    return this.chunks.get(chunkIndex(cx, cz));
  }

  get built(): number {
    return this.chunks.size;
  }

  update(camera: PerspectiveCamera): { drawn: number; built: number } {
    camera.updateMatrixWorld();
    this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.matrix);
    const eye = camera.getWorldPosition(new Vector3());
    const loose = new Box3();
    let drawn = 0;
    let builtNow = 0;
    for (let cz = 0; cz < CHUNKS_PER_SIDE; cz++) {
      for (let cx = 0; cx < CHUNKS_PER_SIDE; cx++) {
        const key = chunkIndex(cx, cz);
        let mesh = this.chunks.get(key);
        if (!mesh) {
          // Before the chunk exists: its rectangle between the whole terrain's heights.
          toScene(cx * CHUNK_M, this.terrain.minY, (cz + 1) * CHUNK_M, loose.min);
          toScene((cx + 1) * CHUNK_M, this.terrain.maxY, cz * CHUNK_M, loose.max);
          const s = chunkSelection(loose, this.frustum, eye);
          if (!s.inRange || !s.inFrustum) continue;
          mesh = new Mesh(buildChunkGeometry(this.terrain, cx, cz), this.material);
          mesh.frustumCulled = false;
          mesh.name = `terrain-${cx}-${cz}`;
          this.chunks.set(key, mesh);
          this.object.add(mesh);
          builtNow++;
        }
        const bounds = mesh.geometry.boundingBox as Box3;
        const s = chunkSelection(bounds, this.frustum, eye);
        mesh.visible = s.inRange && s.inFrustum;
        if (mesh.visible) drawn++;
      }
    }
    return { drawn, built: builtNow };
  }

  dispose(): void {
    for (const mesh of this.chunks.values()) mesh.geometry.dispose();
    this.material.dispose();
    this.chunks.clear();
    this.object.clear();
  }
}
