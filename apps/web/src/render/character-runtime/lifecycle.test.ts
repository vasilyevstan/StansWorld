import {
  Bone,
  BoxGeometry,
  Group,
  MeshBasicMaterial,
  Object3D,
  Skeleton,
  SkinnedMesh,
} from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CharacterRuntimeError } from './errors';

// Only the loader entry point, the texture pool and the KTX2 loader are replaced: the asset, the
// instance and the runtime are the real ones, so the throwing user code below (listeners on the
// parent, on the root and on geometries) runs through the real teardown.
const mocks = vi.hoisted(() => ({
  log: [] as string[],
  loads: [] as { finish: (asset: unknown) => void }[],
}));

vi.mock('./asset', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./asset')>()),
  loadAsset: vi.fn(
    () =>
      new Promise((resolve) => {
        mocks.loads.push({ finish: resolve });
      }),
  ),
}));

vi.mock('./textures', () => ({
  TexturePool: class {
    dispose() {
      mocks.log.push('pool');
    }
  },
}));

vi.mock('three/addons/loaders/KTX2Loader.js', () => ({
  KTX2Loader: class {
    setTranscoderPath() {
      return this;
    }
    setWorkerLimit() {
      return this;
    }
    detectSupport() {
      return this;
    }
    dispose() {
      mocks.log.push('loader');
    }
  },
}));

import { Asset } from './asset';
import { CharacterRuntime } from './index';
import { BANDS, type PackPlan } from './plan';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const make = () => {
  const parent = new Object3D();
  const runtime = new CharacterRuntime({
    renderer: {} as never,
    parent,
    tier: 'high',
    baseUrl: '/',
  });
  return { parent, runtime };
};

// A pack with two drawn classes per band; `thrown` collects what its geometry's dispose
// listener throws (a new error each time, so the first one is told from the rest).
const makeAsset = (url: string, thrown?: Error[]) => {
  const bone = new Bone();
  const skeleton = new Skeleton([bone]);
  const material = new MeshBasicMaterial();
  const geometry = new BoxGeometry(1, 1, 1);
  if (thrown)
    geometry.addEventListener('dispose', () => {
      const error = new Error(`geometry ${thrown.length}`);
      thrown.push(error);
      throw error;
    });
  const template = new Group();
  const armature = new Group();
  armature.name = 'Armature';
  armature.add(bone);
  const parts = new Group();
  parts.name = 'Parts';
  for (const band of BANDS)
    for (const node of ['m', 'n']) {
      const mesh = new SkinnedMesh(geometry, material);
      mesh.name = `${node}_${band}`;
      mesh.bind(skeleton);
      parts.add(mesh);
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
  const lease = {
    release: () => mocks.log.push(`lease ${url}`),
    commit: () => undefined,
  };
  return { asset: new Asset(url, plan, template, [], lease as never), material };
};

const leases = (url: string) => mocks.log.filter((entry) => entry === `lease ${url}`).length;

const settled = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return 'resolved';
};

const load = async (runtime: CharacterRuntime, url: string, asset: Asset, merge = false) => {
  const index = mocks.loads.length;
  const spawned = runtime.spawn(url, { band: 'lod0', merge });
  await tick();
  mocks.loads[index].finish(asset);
  return spawned;
};

beforeEach(() => {
  mocks.log.length = 0;
  mocks.loads.length = 0;
});

const nothingLeft = (runtime: CharacterRuntime, parent: Object3D, asset: Asset) => {
  const stats = runtime.stats();
  expect(
    { assets: stats.assets, instances: stats.instances, children: parent.children.length },
    'what is left',
  ).toEqual({ assets: 0, instances: 0, children: 0 });
  expect(asset.holders, 'holders').toBe(0);
};

describe('user code that throws in a lifecycle step (E9)', () => {
  it('F1: a childadded listener that disposes and then throws: the spawn settles disposed, nothing stays', async () => {
    const { parent, runtime } = make();
    let done: Promise<void> | undefined;
    parent.addEventListener('childadded', () => {
      done = runtime.dispose();
      throw new Error('listener boom');
    });
    const { asset } = makeAsset('a');
    const spawned = settled(load(runtime, 'a', asset));
    await tick();
    expect(done, 'the listener ran').toBeDefined();
    const outcome = await spawned;
    expect(outcome).toBeInstanceOf(CharacterRuntimeError);
    expect((outcome as CharacterRuntimeError).code).toBe('disposed');
    expect(await settled(done as Promise<void>)).toBe('resolved');
    nothingLeft(runtime, parent, asset);
    expect(leases('a')).toBe(1);
  });

  it('F1b: a childadded listener that only throws: the spawn rejects with that very error and the root is gone', async () => {
    const { parent, runtime } = make();
    const boom = new Error('listener boom');
    parent.addEventListener('childadded', () => {
      throw boom;
    });
    const { asset } = makeAsset('a');
    const outcome = await settled(load(runtime, 'a', asset));
    expect(outcome).toBe(boom);
    nothingLeft(runtime, parent, asset);
    expect(leases('a')).toBe(1);
    expect(await settled(runtime.dispose())).toBe('resolved');
  });

  it("F2: the listener disposes and the asset throws while the spawn gives back: disposed once, the release error is the runtime's", async () => {
    const { parent, runtime } = make();
    let done: Promise<unknown> | undefined;
    parent.addEventListener('childadded', () => {
      done = settled(runtime.dispose());
    });
    const thrown: Error[] = [];
    const { asset } = makeAsset('a', thrown);
    const spawned = settled(load(runtime, 'a', asset));
    await tick();
    const outcome = await spawned;
    expect((outcome as CharacterRuntimeError).code).toBe('disposed');
    expect(thrown.length, 'the asset threw').toBeGreaterThan(0);
    expect(await done).toBe(thrown[0]);
    nothingLeft(runtime, parent, asset);
    expect(leases('a')).toBe(1);
  });

  it('F3: a throwing childremoved listener during the teardown: the holder still goes back, dispose() rejects with that error', async () => {
    const { parent, runtime } = make();
    const { asset } = makeAsset('a');
    await load(runtime, 'a', asset);
    const boom = new Error('listener boom');
    parent.addEventListener('childremoved', () => {
      throw boom;
    });
    expect(await settled(runtime.dispose())).toBe(boom);
    nothingLeft(runtime, parent, asset);
    expect(leases('a')).toBe(1);
    expect(mocks.log).toContain('pool');
    expect(mocks.log).toContain('loader');
  });

  it('F3 with two instances: every instance, the pool and the loader are done; the first error wins', async () => {
    const { parent, runtime } = make();
    const a = makeAsset('a').asset;
    const b = makeAsset('b').asset;
    await load(runtime, 'a', a);
    await load(runtime, 'b', b);
    const errors: Error[] = [];
    parent.addEventListener('childremoved', () => {
      const error = new Error(`listener ${errors.length}`);
      errors.push(error);
      throw error;
    });
    expect(await settled(runtime.dispose())).toBe(errors[0]);
    expect(errors).toHaveLength(2);
    nothingLeft(runtime, parent, a);
    expect(b.holders).toBe(0);
    expect([leases('a'), leases('b')]).toEqual([1, 1]);
    expect(mocks.log).toContain('pool');
    expect(mocks.log).toContain('loader');
  });

  it('instance.dispose() with a throwing childremoved rejects with it, returns the holder once and a second call is the same settled promise', async () => {
    const { parent, runtime } = make();
    const { asset } = makeAsset('a');
    const instance = await load(runtime, 'a', asset);
    const boom = new Error('listener boom');
    parent.addEventListener('childremoved', () => {
      throw boom;
    });
    const first = instance.dispose();
    expect(instance.dispose()).toBe(first);
    expect(await settled(first)).toBe(boom);
    expect(asset.holders).toBe(0);
    expect(instance.dispose()).toBe(first);
    expect(leases('a')).toBe(1);
    expect(runtime.stats().instances).toBe(0);
  });

  it('a throwing childremoved on the instance root while the drawn meshes come off: every held merged geometry is still released', async () => {
    const { runtime } = make();
    const { asset } = makeAsset('a');
    const instance = await load(runtime, 'a', asset, true);
    expect(asset.mergedGeometries, 'two merged classes are held').toBe(2);
    const errors: Error[] = [];
    instance.root.addEventListener('childremoved', () => {
      const error = new Error(`mesh ${errors.length}`);
      errors.push(error);
      throw error;
    });
    expect(await settled(instance.dispose())).toBe(errors[0]);
    expect(errors.length, 'every drawn mesh was detached').toBe(2);
    expect(asset.mergedGeometries).toBe(0);
    expect(asset.holders).toBe(0);
  });

  it('Asset.dispose() with a throwing geometry listener still disposes the materials and releases the lease, and rethrows the first error', () => {
    const thrown: Error[] = [];
    const { asset, material } = makeAsset('a', thrown);
    let materialDisposed = 0;
    material.addEventListener('dispose', () => materialDisposed++);
    let caught: unknown;
    try {
      asset.dispose();
    } catch (error) {
      caught = error;
    }
    expect(thrown.length).toBeGreaterThan(0);
    expect(caught).toBe(thrown[0]);
    expect(materialDisposed).toBe(1);
    expect(leases('a')).toBe(1);
  });

  it('a load that finishes after dispose() and whose asset throws while it is freed inline: the spawn is disposed, dispose() rejects with that error', async () => {
    const { parent, runtime } = make();
    const thrown: Error[] = [];
    const { asset } = makeAsset('a', thrown);
    const spawned = settled(runtime.spawn('a', { band: 'lod0', merge: false }));
    await tick();
    const done = settled(runtime.dispose());
    mocks.loads[0].finish(asset);
    expect(((await spawned) as CharacterRuntimeError).code).toBe('disposed');
    expect(await done).toBe(thrown[0]);
    nothingLeft(runtime, parent, asset);
    expect(leases('a')).toBe(1);
  });

  it('a give-back error of a spawn comes before the errors of the instances that were already registered', async () => {
    const { parent, runtime } = make();
    const registered = makeAsset('a').asset;
    const first = await load(runtime, 'a', registered);
    parent.addEventListener('childremoved', (event) => {
      if ((event as unknown as { child: Object3D }).child === first.root)
        throw new Error('registered instance');
    });
    parent.addEventListener('childadded', () => void runtime.dispose().catch(() => undefined));
    const thrown: Error[] = [];
    const late = makeAsset('b', thrown).asset;
    const index = mocks.loads.length;
    const spawned = settled(runtime.spawn('b', { band: 'lod0', merge: false }));
    await tick();
    mocks.loads[index].finish(late);
    expect(((await spawned) as CharacterRuntimeError).code).toBe('disposed');
    await tick();
    // dispose() was started by the listener; read its outcome through a second call.
    expect(await settled(runtime.dispose())).toBe(thrown[0]);
    nothingLeft(runtime, parent, registered);
    expect(late.holders).toBe(0);
  });

  it('instance.dispose() keeps going after the meshes fail to detach: the root still leaves the parent and the first error is the mesh one', async () => {
    const { parent, runtime } = make();
    const { asset } = makeAsset('a');
    const instance = await load(runtime, 'a', asset);
    const meshError = new Error('mesh');
    instance.root.addEventListener('childremoved', () => {
      throw meshError;
    });
    parent.addEventListener('childremoved', () => {
      throw new Error('parent');
    });
    expect(await settled(instance.dispose())).toBe(meshError);
    expect(parent.children).toHaveLength(0);
    expect(asset.holders).toBe(0);
  });

  it('control: without user code that throws, a spawn attaches one root and its disposal leaves nothing', async () => {
    const { parent, runtime } = make();
    const { asset } = makeAsset('a');
    const instance = await load(runtime, 'a', asset);
    expect(parent.children).toHaveLength(1);
    await instance.dispose();
    nothingLeft(runtime, parent, asset);
  });
});
