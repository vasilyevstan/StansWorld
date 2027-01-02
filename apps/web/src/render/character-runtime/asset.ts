import {
  type AnimationClip,
  type BufferGeometry,
  type Group,
  type Material,
  type Mesh,
  type WebGLRenderer,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { CharacterRuntimeError } from './errors';
import { planPack, type Band, type MaterialClass, type PackPlan } from './plan';
import { runAll } from './total';
import { TintMaskPlugin } from './tintMask';
import type { TextureLease, TexturePool } from './textures';

interface Cached {
  geometry: BufferGeometry;
  holders: number;
}

// One loaded pack: its parsed glTF, its plan, the textures it holds through a lease, and the
// merged geometries built from it. Instances borrow from it; it is freed when the last is gone.
export class Asset {
  holders = 0;
  private readonly merged = new Map<string, Cached>();
  private disposed = false;

  constructor(
    readonly url: string,
    readonly plan: PackPlan,
    readonly template: Group,
    readonly clips: readonly AnimationClip[],
    private readonly lease: TextureLease,
  ) {}

  get mergedGeometries(): number {
    return this.merged.size;
  }

  meshNode(name: string): Mesh {
    const node = this.template.getObjectByName(name) as Mesh | undefined;
    if (!node?.isMesh)
      throw new CharacterRuntimeError('bad-pack', `${this.url} has no mesh ${name}`);
    return node;
  }

  // The merged geometry of one class of one band for one part selection, shared by every
  // instance that asks for it; the key is the asset, band, selection and class.
  acquireMerged(band: Band, selection: string, cls: MaterialClass, make: () => BufferGeometry) {
    const key = `${this.url}|${band}|${selection}|${cls}`;
    let entry = this.merged.get(key);
    if (!entry) {
      entry = { geometry: make(), holders: 0 };
      this.merged.set(key, entry);
    }
    entry.holders++;
    return { key, geometry: entry.geometry };
  }

  releaseMerged(key: string): void {
    const entry = this.merged.get(key);
    if (!entry) return;
    entry.holders--;
    if (entry.holders > 0) return;
    this.merged.delete(key);
    entry.geometry.dispose();
  }

  // Every geometry, material and the texture lease goes even when a dispose listener throws; the
  // first error is rethrown. A repeated call, re-entrant or later, returns at once.
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const geometries = new Set<BufferGeometry>();
    for (const entry of this.merged.values()) geometries.add(entry.geometry);
    this.merged.clear();
    const materials = new Set<Material>();
    this.template.traverse((object) => {
      const mesh = object as Mesh;
      if (!mesh.isMesh) return;
      geometries.add(mesh.geometry);
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material])
        materials.add(m);
    });
    runAll([
      ...[...geometries].map((g) => () => g.dispose()),
      ...[...materials].map((m) => () => m.dispose()),
      () => this.lease.release(),
    ]);
  }
}

export interface LoadDeps {
  renderer: WebGLRenderer;
  pool: TexturePool;
  ktx2: KTX2Loader;
}

// Loads a pack, checks it against the plan, and holds its textures. A pack that fails leaves
// nothing behind.
export async function loadAsset(url: string, deps: LoadDeps): Promise<Asset> {
  const lease = deps.pool.lease();
  try {
    const loader = new GLTFLoader()
      .setKTX2Loader(lease.loader as unknown as KTX2Loader)
      .setMeshoptDecoder(MeshoptDecoder)
      .register((parser) => new TintMaskPlugin(parser));
    const gltf = await loader.loadAsync(url);
    const plan = planPack(gltf.parser.json);
    // Three draws a double-sided blended material twice (back faces, then front); a glass part
    // costs one draw call and its own triangles once.
    gltf.scene.traverse((object) => {
      const material = (object as { material?: Material | Material[] }).material;
      for (const m of Array.isArray(material) ? material : material ? [material] : [])
        if (m.transparent) m.forceSinglePass = true;
    });
    lease.commit(deps.renderer);
    return new Asset(url, plan, gltf.scene, gltf.animations, lease);
  } catch (error) {
    // the load's own error is the one to report; a cleanup failure is dropped
    try {
      lease.release();
    } catch {
      // dropped
    }
    throw error;
  }
}
