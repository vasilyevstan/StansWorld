import {
  Bone,
  BoxGeometry,
  CompressedTexture,
  Group,
  MeshBasicMaterial,
  Skeleton,
  SkinnedMesh,
} from 'three';
import { describe, expect, it, vi } from 'vitest';
import { Asset, loadAsset } from './asset';
import { CharacterInstance } from './instance';
import { TextureLedger } from './ledger';
import { BANDS, type PackPlan } from './plan';
import { TexturePool } from './textures';

// The glTF loader asks the lease for one texture and then fails to parse.
vi.mock('three/addons/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class {
    loader!: { load: (...args: unknown[]) => void };
    setKTX2Loader(loader: { load: (...args: unknown[]) => void }) {
      this.loader = loader;
      return this;
    }
    setMeshoptDecoder() {
      return this;
    }
    register() {
      return this;
    }
    async loadAsync(url: string) {
      await new Promise((resolve, reject) =>
        this.loader.load('tex.ktx2', () => resolve(undefined), undefined, reject),
      );
      throw new Error(`parse failed: ${url}`);
    }
  },
}));

// A pack with one skeleton per band, so each band has its own bone texture.
const makeAsset = (releases: string[]) => {
  const material = new MeshBasicMaterial();
  const geometry = new BoxGeometry(1, 1, 1);
  const template = new Group();
  const armature = new Group();
  armature.name = 'Armature';
  const parts = new Group();
  parts.name = 'Parts';
  for (const band of BANDS) {
    const bone = new Bone();
    bone.name = `j_${band}`;
    armature.add(bone);
    const skeleton = new Skeleton([bone]);
    for (const node of ['m', 'n']) {
      const mesh = new SkinnedMesh(geometry, material);
      mesh.name = `${node}_${band}`;
      mesh.bind(skeleton);
      parts.add(mesh);
    }
  }
  template.add(armature, parts);
  const plan = {
    parts: ['body', 'head'],
    bands: Object.fromEntries(
      BANDS.map((band) => [
        band,
        {
          joints: ['j'],
          meshes: [
            { part: 'body', node: `m_${band}`, class: 'opaque', material: 0 },
            { part: 'head', node: `n_${band}`, class: 'cutout', material: 0 },
          ],
          classes: ['opaque', 'cutout'],
        },
      ]),
    ),
    clips: [],
    tinted: [],
  } as unknown as PackPlan;
  const lease = { release: () => releases.push('lease'), commit: () => undefined };
  return { asset: new Asset('pack', plan, template, [], lease as never), geometry, material };
};

describe('every dispose is idempotent from its first instruction and total (E11)', () => {
  it('R8a: a geometry dispose listener that calls asset.dispose() again, and a later call: every release happens once', () => {
    const releases: string[] = [];
    const { asset, geometry, material } = makeAsset(releases);
    const count = { geometry: 0, material: 0 };
    let reentered = false;
    geometry.addEventListener('dispose', () => {
      count.geometry++;
      if (!reentered) {
        reentered = true;
        asset.dispose();
      }
    });
    material.addEventListener('dispose', () => count.material++);
    asset.dispose();
    expect({ ...count, leases: releases.length }, 'after the re-entrant call').toEqual({
      geometry: 1,
      material: 1,
      leases: 1,
    });
    asset.dispose();
    expect({ ...count, leases: releases.length }, 'after a later call').toEqual({
      geometry: 1,
      material: 1,
      leases: 1,
    });
  });

  it('R8a with a throwing listener: the first error is rethrown once and a later call is silent', () => {
    const releases: string[] = [];
    const { asset, geometry } = makeAsset(releases);
    const boom = new Error('geometry listener');
    geometry.addEventListener('dispose', () => {
      throw boom;
    });
    expect(() => asset.dispose()).toThrow(boom);
    expect(releases).toEqual(['lease']);
    expect(() => asset.dispose()).not.toThrow();
    expect(releases).toEqual(['lease']);
  });

  it('R8b: a throwing bone texture listener on the first band leaves no other band skeleton alive', async () => {
    const { asset } = makeAsset([]);
    const instance = new CharacterInstance(asset, { band: 'lod0', merge: true }, async () => {});
    const rigs = (instance as unknown as { rigs: Map<string, { skeleton: Skeleton }> }).rigs;
    for (const rig of rigs.values()) rig.skeleton.computeBoneTexture();
    const thrown = new Error('bone texture listener');
    const first = rigs.get('lodH')!.skeleton.boneTexture!;
    first.addEventListener('dispose', () => {
      throw thrown;
    });
    const result = await instance.dispose().then(
      () => 'resolved',
      (error: unknown) => error,
    );
    expect(result).toBe(thrown);
    // three.js leaves the texture of the band whose listener threw referenced; the rest must be gone
    expect(
      Object.fromEntries([...rigs].map(([band, rig]) => [band, rig.skeleton.boneTexture])),
    ).toEqual(expect.objectContaining({ lod0: null, lod1: null, lod2: null }));
  });

  it('R8c: a pack that fails to parse while a texture dispose listener throws in the cleanup rejects with the parse error', async () => {
    const texture = new CompressedTexture([], 4, 4);
    let disposed = 0;
    texture.addEventListener('dispose', () => {
      disposed++;
      throw new Error('texture listener');
    });
    const loader = {
      load: (_url: string, onLoad: (t: CompressedTexture) => void) => onLoad(texture),
    };
    const ledger = new TextureLedger();
    const pool = new TexturePool(loader as never, ledger);
    const error = await loadAsset('pack.gltf', {
      renderer: {} as never,
      pool,
      ktx2: {} as never,
    }).then(
      () => 'resolved',
      (e: unknown) => e,
    );
    expect((error as Error).message).toBe('parse failed: pack.gltf');
    expect(disposed, 'the texture was disposed').toBe(1);
    expect(ledger.count).toBe(0);
  });
});
