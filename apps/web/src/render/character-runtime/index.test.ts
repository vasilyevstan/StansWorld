import { Object3D } from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CharacterRuntimeError } from './errors';

// Only the asset, the instance, the texture pool and the KTX2 loader are replaced: the runtime's
// own bookkeeping (queue, holders, the closed state) is the real one.
const mocks = vi.hoisted(() => ({
  log: [] as string[],
  loads: [] as {
    pack: string;
    finish: (asset: unknown) => void;
    fail: (error: unknown) => void;
  }[],
  throws: {} as { pool?: Error; loader?: Error },
}));

vi.mock('./asset', () => ({
  Asset: class {},
  loadAsset: vi.fn(
    (pack: string) =>
      new Promise((resolve, reject) => {
        mocks.loads.push({ pack, finish: resolve, fail: reject });
      }),
  ),
}));

vi.mock('./textures', () => ({
  TexturePool: class {
    dispose() {
      mocks.log.push('pool');
      if (mocks.throws.pool) throw mocks.throws.pool;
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
      if (mocks.throws.loader) throw mocks.throws.loader;
    }
  },
}));

vi.mock('./instance', () => ({
  CharacterInstance: class {
    root = new Object3D();
    paused = false;
    constructor(
      _asset: unknown,
      _options: unknown,
      private readonly onDispose: (instance: unknown) => Promise<void>,
    ) {}
    update() {}
    async dispose() {
      mocks.log.push('instance');
      this.root.removeFromParent();
      await this.onDispose(this);
    }
  },
}));

import { CharacterRuntime } from './index';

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

const pack = (url: string) => ({
  url,
  holders: 0,
  mergedGeometries: 0,
  dispose: () => {
    mocks.log.push(`asset ${url}`);
  },
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const closedState = (runtime: CharacterRuntime, parent: Object3D) => {
  const s = runtime.stats();
  return {
    assets: s.assets,
    instances: s.instances,
    merged: s.mergedGeometries,
    count: s.count,
    bytes: s.bytes,
    children: parent.children.length,
  };
};
const EMPTY = { assets: 0, instances: 0, merged: 0, count: 0, bytes: 0, children: 0 };

const code = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    return error instanceof CharacterRuntimeError ? error.code : `other: ${String(error)}`;
  }
  return 'resolved';
};

beforeEach(() => {
  mocks.log.length = 0;
  mocks.loads.length = 0;
  delete mocks.throws.pool;
  delete mocks.throws.loader;
});

describe('CharacterRuntime.dispose', () => {
  it('A: a spawn still loading when dispose() starts settles as disposed and leaves nothing', async () => {
    const { parent, runtime } = make();
    const spawned = code(runtime.spawn('a', {} as never));
    await tick();
    const done = runtime.dispose();
    mocks.loads[0].finish(pack('a'));
    await done;
    expect(await spawned).toBe('disposed');
    expect(closedState(runtime, parent)).toEqual(EMPTY);
    expect(mocks.log.filter((e) => e === 'asset a')).toHaveLength(1);
    expect(mocks.log).not.toContain('instance');
    expect(mocks.log.indexOf('asset a')).toBeLessThan(mocks.log.indexOf('pool'));
  });

  it('A2: two spawns of one pack in flight: one load, both disposed, the asset freed once', async () => {
    const { parent, runtime } = make();
    const first = code(runtime.spawn('a', {} as never));
    const second = code(runtime.spawn('a', {} as never));
    await tick();
    const done = runtime.dispose();
    mocks.loads[0].finish(pack('a'));
    await done;
    expect([await first, await second]).toEqual(['disposed', 'disposed']);
    expect(mocks.loads).toHaveLength(1);
    expect(closedState(runtime, parent)).toEqual(EMPTY);
    expect(mocks.log.filter((e) => e === 'asset a')).toHaveLength(1);
  });

  it('a spawn that finishes its load before dispose() is awaited is also settled first', async () => {
    const { parent, runtime } = make();
    const spawned = code(runtime.spawn('a', {} as never));
    await tick();
    const done = runtime.dispose();
    mocks.loads[0].finish(pack('a'));
    await tick();
    expect(await spawned).toBe('disposed');
    await done;
    expect(closedState(runtime, parent)).toEqual(EMPTY);
  });

  it('a spawn that had finished is disposed with the runtime', async () => {
    const { parent, runtime } = make();
    const spawned = runtime.spawn('a', {} as never);
    await tick();
    mocks.loads[0].finish(pack('a'));
    await spawned;
    expect(closedState(runtime, parent)).toMatchObject({ assets: 1, instances: 1, children: 1 });
    await runtime.dispose();
    expect(closedState(runtime, parent)).toEqual(EMPTY);
    expect(mocks.log.filter((e) => e === 'instance')).toHaveLength(1);
    expect(mocks.log.filter((e) => e === 'asset a')).toHaveLength(1);
  });

  it('B: a spawn after dispose() is the typed error and loads nothing', async () => {
    const { parent, runtime } = make();
    await runtime.dispose();
    expect(await code(runtime.spawn('a', {} as never))).toBe('disposed');
    await tick();
    expect(mocks.loads).toHaveLength(0);
    expect(closedState(runtime, parent)).toEqual(EMPTY);
  });

  it('closes synchronously: a spawn called right after dispose() started is refused', async () => {
    const { runtime } = make();
    const done = runtime.dispose();
    expect(await code(runtime.spawn('a', {} as never))).toBe('disposed');
    await done;
    expect(mocks.loads).toHaveLength(0);
  });

  it('is idempotent: the second call is the same completion and frees nothing twice', async () => {
    const { runtime } = make();
    const spawned = runtime.spawn('a', {} as never);
    await tick();
    mocks.loads[0].finish(pack('a'));
    await spawned;
    const first = runtime.dispose();
    const second = runtime.dispose();
    expect(second).toBe(first);
    await first;
    await runtime.dispose();
    expect(mocks.log.filter((e) => e === 'pool')).toHaveLength(1);
    expect(mocks.log.filter((e) => e === 'loader')).toHaveLength(1);
    expect(mocks.log.filter((e) => e === 'asset a')).toHaveLength(1);
  });

  it('disposes the pool and the loader only after the last release', async () => {
    const { runtime } = make();
    const spawned = code(runtime.spawn('a', {} as never));
    const kept = runtime.spawn('b', {} as never);
    await tick();
    mocks.loads[0].finish(pack('a'));
    await tick();
    mocks.loads[1].finish(pack('b'));
    await kept.catch(() => undefined);
    const done = runtime.dispose();
    await done;
    await spawned;
    expect(mocks.log.slice(-2)).toEqual(['pool', 'loader']);
    expect(mocks.log.lastIndexOf('asset a')).toBeLessThan(mocks.log.indexOf('pool'));
    expect(mocks.log.lastIndexOf('asset b')).toBeLessThan(mocks.log.indexOf('pool'));
    expect(mocks.log.lastIndexOf('instance')).toBeLessThan(mocks.log.indexOf('pool'));
  });

  it('disposing at any microtask after the load finishes leaves nothing, whichever side of the spawn it lands on', async () => {
    const outcomes = new Set<string>();
    for (let ticks = 0; ticks < 14; ticks++) {
      mocks.log.length = 0;
      mocks.loads.length = 0;
      const { parent, runtime } = make();
      const spawned = code(runtime.spawn('a', {} as never));
      await tick();
      mocks.loads[0].finish(pack('a'));
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      const done = runtime.dispose();
      outcomes.add(await spawned);
      await done;
      const at = `after ${ticks} microtasks`;
      expect(closedState(runtime, parent), at).toEqual(EMPTY);
      expect(
        mocks.log.filter((e) => e === 'asset a'),
        at,
      ).toHaveLength(1);
      expect(mocks.log.slice(-2), at).toEqual(['pool', 'loader']);
      expect(mocks.log.filter((e) => e === 'instance').length, at).toBeLessThanOrEqual(1);
    }
    expect([...outcomes].sort(), 'both sides of the race were visited').toEqual([
      'disposed',
      'resolved',
    ]);
  });

  it('a dispose landing between a finished job and the spawn continuation settles the spawn as disposed and frees what it took', async () => {
    const { parent, runtime } = make();
    let done: Promise<void> | undefined;
    let held = 0;
    const asset = {
      url: 'a',
      mergedGeometries: 0,
      get holders() {
        return held;
      },
      set holders(value: number) {
        held = value;
        // Queued inside the job's last synchronous stretch: it runs after the job has returned
        // and before the spawn continues.
        if (value === 1 && !done)
          queueMicrotask(() => {
            done = runtime.dispose();
          });
      },
      dispose: () => {
        mocks.log.push('asset a');
      },
    };
    const spawned = code(runtime.spawn('a', {} as never));
    await tick();
    mocks.loads[0].finish(asset);
    await tick();
    expect(done, 'the dispose ran in the window').toBeDefined();
    await done;
    expect(await spawned).toBe('disposed');
    expect(closedState(runtime, parent)).toEqual(EMPTY);
    expect(mocks.log.filter((e) => e === 'asset a')).toHaveLength(1);
    expect(mocks.log.indexOf('asset a')).toBeLessThan(mocks.log.indexOf('pool'));
  });

  it('a spawn after dispose() is refused without waiting for a load still in flight', async () => {
    const { runtime } = make();
    const first = code(runtime.spawn('a', {} as never));
    await tick();
    const done = runtime.dispose();
    const second = await Promise.race([
      code(runtime.spawn('b', {} as never)),
      tick().then(() => 'still waiting'),
    ]);
    expect(second).toBe('disposed');
    mocks.loads[0].finish(pack('a'));
    await done;
    expect(await first).toBe('disposed');
  });

  it('a load that fails after dispose() was called settles the spawn as disposed', async () => {
    const { parent, runtime } = make();
    const spawned = code(runtime.spawn('a', {} as never));
    await tick();
    const done = runtime.dispose();
    mocks.loads[0].fail(new Error('network failed'));
    await done;
    expect(await spawned).toBe('disposed');
    expect(closedState(runtime, parent)).toEqual(EMPTY);
    expect(mocks.log).toEqual(['pool', 'loader']);
  });

  it('a listener that disposes the runtime while the spawn attaches makes the spawn settle disposed and give the instance back', async () => {
    const { parent, runtime } = make();
    let done: Promise<void> | undefined;
    parent.addEventListener('childadded', () => {
      done = runtime.dispose();
    });
    const spawned = code(runtime.spawn('a', {} as never));
    await tick();
    mocks.loads[0].finish(pack('a'));
    await tick();
    expect(done, 'the listener ran').toBeDefined();
    await done;
    expect(await spawned).toBe('disposed');
    expect(closedState(runtime, parent)).toEqual(EMPTY);
    expect(mocks.log).toEqual(['instance', 'asset a', 'pool', 'loader']);
  });

  it('a release that throws does not stop the teardown: every step runs and the first error is the rejection', async () => {
    const { parent, runtime } = make();
    const first = runtime.spawn('a', {} as never);
    await tick();
    const firstError = new Error('release failed');
    mocks.loads[0].finish({
      ...pack('a'),
      dispose: () => {
        mocks.log.push('asset a');
        throw firstError;
      },
    });
    await first;
    const second = runtime.spawn('b', {} as never);
    await tick();
    mocks.loads[1].finish({
      ...pack('b'),
      dispose: () => {
        mocks.log.push('asset b');
        throw new Error('release failed');
      },
    });
    await second;
    const done = runtime.dispose();
    const message = await done.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    expect(message).toBe(firstError);
    expect(runtime.dispose()).toBe(done);
    expect(closedState(runtime, parent)).toEqual(EMPTY);
    expect(mocks.log).toEqual(['instance', 'asset a', 'instance', 'asset b', 'pool', 'loader']);
  });

  it('a pool whose dispose throws does not stop the loader; dispose() rejects with the pool error', async () => {
    const { parent, runtime } = make();
    mocks.throws.pool = new Error('pool failed');
    const spawned = runtime.spawn('a', {} as never);
    await tick();
    mocks.loads[0].finish(pack('a'));
    await spawned;
    const done = runtime.dispose();
    const error = await done.then(
      () => 'resolved',
      (e: unknown) => e,
    );
    expect(error).toBe(mocks.throws.pool);
    expect(mocks.log).toEqual(['instance', 'asset a', 'pool', 'loader']);
    expect(runtime.dispose()).toBe(done);
    expect(closedState(runtime, parent)).toEqual(EMPTY);
  });

  it('a loader whose dispose throws after an earlier error keeps the first error', async () => {
    const { runtime } = make();
    mocks.throws.pool = new Error('pool failed');
    mocks.throws.loader = new Error('loader failed');
    const spawned = runtime.spawn('a', {} as never);
    await tick();
    mocks.loads[0].finish(pack('a'));
    await spawned;
    const error = await runtime.dispose().then(
      () => 'resolved',
      (e: unknown) => e,
    );
    expect(error).toBe(mocks.throws.pool);
    expect(mocks.log).toEqual(['instance', 'asset a', 'pool', 'loader']);
  });

  it('a loader whose dispose throws rejects dispose() with it', async () => {
    const { runtime } = make();
    mocks.throws.loader = new Error('loader failed');
    const spawned = runtime.spawn('a', {} as never);
    await tick();
    mocks.loads[0].finish(pack('a'));
    await spawned;
    const error = await runtime.dispose().then(
      () => 'resolved',
      (e: unknown) => e,
    );
    expect(error).toBe(mocks.throws.loader);
    expect(mocks.log).toEqual(['instance', 'asset a', 'pool', 'loader']);
  });

  it('does nothing in update() once closed', async () => {
    const { runtime } = make();
    await runtime.dispose();
    expect(() => runtime.update(1)).not.toThrow();
  });
});
