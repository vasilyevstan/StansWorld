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
import type { CharacterInstance } from './instance';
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

  it('R1: a childremoved listener that disposes the instance again gets the very same promise and the holder goes back once', async () => {
    const { parent, runtime } = make();
    const { asset } = makeAsset('a');
    const instance = await load(runtime, 'a', asset);
    let inner: Promise<void> | undefined;
    parent.addEventListener('childremoved', () => {
      inner = instance.dispose();
    });
    const outer = instance.dispose();
    expect(await settled(outer)).toBe('resolved');
    expect(inner, 'the listener ran').toBeDefined();
    expect(inner).toBe(outer);
    expect(asset.holders).toBe(0);
    expect(leases('a')).toBe(1);
    nothingLeft(runtime, parent, asset);
  });

  it('R1b: the runtime tears the instance down and a listener disposes it directly: the holder goes back once', async () => {
    const { parent, runtime } = make();
    const { asset } = makeAsset('a');
    const instance = await load(runtime, 'a', asset);
    let inner: Promise<void> | undefined;
    parent.addEventListener('childremoved', () => {
      inner = instance.dispose();
    });
    expect(await settled(runtime.dispose())).toBe('resolved');
    expect(inner, 'the listener ran').toBeDefined();
    expect(inner).toBe(instance.dispose());
    expect(asset.holders).toBe(0);
    expect(leases('a')).toBe(1);
    nothingLeft(runtime, parent, asset);
  });

  it('R2: two instances share a pack; a re-entering listener on A must not free the pack under B', async () => {
    const { parent, runtime } = make();
    const { asset } = makeAsset('a');
    const a = await load(runtime, 'a', asset);
    const b = await runtime.spawn('a', { band: 'lod0', merge: false });
    expect(asset.holders).toBe(2);
    parent.addEventListener('childremoved', (event) => {
      if ((event as unknown as { child: Object3D }).child === a.root) void a.dispose();
    });
    expect(await settled(a.dispose())).toBe('resolved');
    expect(asset.holders, 'B still holds the pack').toBe(1);
    expect(leases('a'), 'the pack is not freed while B lives').toBe(0);
    expect(runtime.stats().assets).toBe(1);
    expect(b.root.parent).toBe(parent);
    expect(await settled(b.dispose())).toBe('resolved');
    expect(asset.holders).toBe(0);
    expect(leases('a')).toBe(1);
    nothingLeft(runtime, parent, asset);
  });

  it('R3: a dispose listener on the merged geometry of a drawn mesh re-enters instance.dispose() while teardown releases it', async () => {
    const { parent, runtime } = make();
    const { asset } = makeAsset('a');
    const instance = await load(runtime, 'a', asset, true);
    const drawn = instance.root.children.filter(
      (child) => (child as { isSkinnedMesh?: boolean }).isSkinnedMesh,
    ) as SkinnedMesh[];
    expect(drawn).toHaveLength(2);
    let inner: Promise<void> | undefined;
    const seenMerged: number[] = [];
    for (const mesh of drawn)
      mesh.geometry.addEventListener('dispose', () => {
        seenMerged.push(asset.mergedGeometries);
        inner ??= instance.dispose();
      });
    const outer = instance.dispose();
    expect(await settled(outer)).toBe('resolved');
    expect(inner, 'the listener ran').toBeDefined();
    expect(inner).toBe(outer);
    expect(seenMerged, 'the entry is forgotten before the geometry is disposed').toEqual([1, 0]);
    expect(asset.mergedGeometries).toBe(0);
    expect(leases('a')).toBe(1);
    nothingLeft(runtime, parent, asset);
  });

  describe('setBand with a listener on the instance root that throws', () => {
    const meshes = (instance: CharacterInstance) =>
      instance.root.children
        .filter((child) => (child as { isSkinnedMesh?: boolean }).isSkinnedMesh)
        .map((mesh) => mesh.name)
        .sort();

    it('R4: a childremoved listener throws while the old band comes off: the new band is built and the error is the first', async () => {
      const { runtime } = make();
      const { asset } = makeAsset('a');
      const instance = await load(runtime, 'a', asset);
      const errors: Error[] = [];
      const listener = () => {
        const error = new Error(`removed ${errors.length}`);
        errors.push(error);
        throw error;
      };
      instance.root.addEventListener('childremoved', listener);
      let caught: unknown;
      try {
        instance.setBand('lod1');
      } catch (error) {
        caught = error;
      }
      instance.root.removeEventListener('childremoved', listener);
      expect(caught).toBe(errors[0]);
      expect(instance.band).toBe('lod1');
      expect(meshes(instance)).toEqual(['m_lod1', 'n_lod1']);
      instance.setBand('lod0');
      expect(instance.band).toBe('lod0');
      expect(meshes(instance)).toEqual(['m_lod0', 'n_lod0']);
      await runtime.dispose();
    });

    it('R5: a childadded listener throws while the new band is attached: no ghost mesh, every mesh tracked, the error is the first', async () => {
      const { runtime } = make();
      const { asset } = makeAsset('a');
      const instance = await load(runtime, 'a', asset);
      const errors: Error[] = [];
      const listener = () => {
        const error = new Error(`added ${errors.length}`);
        errors.push(error);
        throw error;
      };
      instance.root.addEventListener('childadded', listener);
      let caught: unknown;
      try {
        instance.setBand('lod1');
      } catch (error) {
        caught = error;
      }
      instance.root.removeEventListener('childadded', listener);
      expect(caught).toBe(errors[0]);
      expect(instance.band).toBe('lod1');
      expect(meshes(instance)).toEqual(['m_lod1', 'n_lod1']);
      instance.setBand('lod2');
      expect(meshes(instance)).toEqual(['m_lod2', 'n_lod2']);
      await runtime.dispose();
    });
  });

  it('X03: a construction that throws (unknown part) gives the asset back', async () => {
    const { parent, runtime } = make();
    const { asset } = makeAsset('a');
    const other = await load(runtime, 'a', asset);
    const spawned = runtime.spawn('a', { band: 'lod0', parts: ['no-such-part'] });
    const error = (await settled(spawned)) as { code?: string };
    expect(error.code).toBe('unknown-part');
    expect(asset.holders, 'only the other instance holds the pack').toBe(1);
    expect(runtime.stats().instances).toBe(1);
    await other.dispose();
    nothingLeft(runtime, parent, asset);
    expect(leases('a')).toBe(1);
  });

  it('X03 alone: the failing construction of the only user frees the pack', async () => {
    const { parent, runtime } = make();
    const { asset } = makeAsset('a');
    const spawned = runtime.spawn('a', { band: 'lod0', parts: ['no-such-part'] });
    await tick();
    mocks.loads[0].finish(asset);
    expect(((await settled(spawned)) as { code?: string }).code).toBe('unknown-part');
    nothingLeft(runtime, parent, asset);
    expect(leases('a')).toBe(1);
  });

  it('X55: the step error and the give-back error both happen: dispose() rejects with the step error', async () => {
    const { parent, runtime } = make();
    const thrown: Error[] = [];
    const { asset } = makeAsset('a', thrown);
    const instance = await load(runtime, 'a', asset);
    const step = new Error('step');
    parent.addEventListener('childremoved', () => {
      throw step;
    });
    expect(await settled(instance.dispose())).toBe(step);
    expect(thrown.length, 'the give-back failed too').toBeGreaterThan(0);
    expect(asset.holders).toBe(0);
  });

  it.each([undefined, 0])(
    'X34: a listener that throws %s: instance.dispose() rejects with that very value',
    async (value) => {
      const { parent, runtime } = make();
      const { asset } = makeAsset('a');
      const instance = await load(runtime, 'a', asset);
      parent.addEventListener('childremoved', () => {
        throw value;
      });
      expect(await settled(instance.dispose())).toBe(value);
      expect(asset.holders).toBe(0);
    },
  );

  describe('a listener on the instance root disposes the instance during setBand (R7)', () => {
    const meshes = (instance: CharacterInstance) =>
      instance.root.children
        .filter((child) => (child as { isSkinnedMesh?: boolean }).isSkinnedMesh)
        .map((mesh) => mesh.name)
        .sort();

    it('R7c: a childremoved listener disposes while the old band comes off: nothing is attached afterwards', async () => {
      const { parent, runtime } = make();
      const { asset } = makeAsset('a');
      const instance = await load(runtime, 'a', asset);
      let fired = 0;
      instance.root.addEventListener('childremoved', () => {
        if (fired++ === 0) void instance.dispose();
      });
      instance.setBand('lod1');
      expect(fired).toBeGreaterThan(0);
      expect(meshes(instance), 'nothing under the disposed root').toEqual([]);
      await runtime.dispose();
      expect(asset.holders).toBe(0);
      expect(leases('a')).toBe(1);
      nothingLeft(runtime, parent, asset);
    });

    it('R7c with merge and a second instance on the pack: the other instance keeps its geometry and its holder', async () => {
      const { parent, runtime } = make();
      const { asset } = makeAsset('a');
      const a = await load(runtime, 'a', asset, true);
      const b = await runtime.spawn('a', { band: 'lod0', merge: true });
      const drawnB = b.root.children.filter(
        (child) => (child as { isSkinnedMesh?: boolean }).isSkinnedMesh,
      ) as SkinnedMesh[];
      let disposedB = 0;
      for (const mesh of drawnB) mesh.geometry.addEventListener('dispose', () => disposedB++);
      expect(asset.holders).toBe(2);
      let fired = 0;
      a.root.addEventListener('childremoved', () => {
        if (fired++ === 0) void a.dispose();
      });
      a.setBand('lod1');
      await tick();
      expect(meshes(a)).toEqual([]);
      expect(disposedB, "B's merged geometry is not disposed").toBe(0);
      expect(asset.holders, 'A gave its holder back once').toBe(1);
      expect(asset.mergedGeometries, "B's two merged geometries only").toBe(2);
      expect(leases('a')).toBe(0);
      await b.dispose();
      expect(asset.holders).toBe(0);
      expect(leases('a')).toBe(1);
      nothingLeft(runtime, parent, asset);
    });

    it('a childadded listener disposes while a merged band attaches: the loop-top guard stops the acquisition', async () => {
      const { runtime } = make();
      const { asset } = makeAsset('a');
      const a = await load(runtime, 'a', asset, true);
      const b = await runtime.spawn('a', { band: 'lod0', merge: true });
      const before = asset.mergedGeometries;
      let fired = 0;
      a.root.addEventListener('childadded', () => {
        if (fired++ === 0) void a.dispose();
      });
      a.setBand('lod1');
      await tick();
      expect(fired, 'the listener ran once').toBe(1);
      expect(asset.mergedGeometries, 'no merged geometry acquired for the disposed A').toBe(before);
      await b.dispose();
      expect(asset.mergedGeometries).toBe(0);
    });

    it('R7d: a childadded listener disposes while the new band attaches: no further mesh is added', async () => {
      const { parent, runtime } = make();
      const { asset } = makeAsset('a');
      const instance = await load(runtime, 'a', asset);
      let fired = 0;
      instance.root.addEventListener('childadded', () => {
        if (fired++ === 0) void instance.dispose();
      });
      instance.setBand('lod1');
      expect(fired, 'only the first mesh was attached').toBe(1);
      expect(meshes(instance)).toEqual([]);
      await runtime.dispose();
      expect(asset.holders).toBe(0);
      nothingLeft(runtime, parent, asset);
    });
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
