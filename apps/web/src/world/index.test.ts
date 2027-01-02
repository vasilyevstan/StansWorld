import { describe, expect, it } from 'vitest';
import { createTestWorld, worldHash } from '@stansworld/world';
import {
  RELOADED_KEY,
  RESUME_KEY,
  clearReloadMark,
  consumeResume,
  createReloader,
  loadFixtureWorld,
} from './index';

function memory() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

describe('loadFixtureWorld', () => {
  it('builds the world the server runs: its hash is the hash of the three fixture files', () => {
    const files = createTestWorld('a');
    const loaded = loadFixtureWorld();
    expect(loaded.hash).toBe(worldHash(files.terrain, files.decks, files.nav));
    expect(loadFixtureWorld('b').hash).not.toBe(loaded.hash);
    expect(loaded.world.nav).toEqual(files.nav);
  });
});

describe('createReloader', () => {
  it('reloads the page once and leaves the mark; the second call is a dead end', async () => {
    const store = memory();
    let reloads = 0;
    const reload = createReloader(
      store,
      () => reloads++,
      () => undefined,
    );
    let settled = false;
    void reload().then(
      () => (settled = true),
      () => (settled = true),
    );
    await Promise.resolve();
    expect(reloads).toBe(1);
    expect(store.map.get(RELOADED_KEY)).toBe('1');
    expect(settled).toBe(false);
    await expect(
      createReloader(
        store,
        () => reloads++,
        () => 9,
      )(),
    ).rejects.toThrow(/after a reload/);
    expect(reloads).toBe(1);
    // the dead end stores nothing: no id to resume into a page that will not reload again
    expect(store.map.has(RESUME_KEY)).toBe(false);
  });

  it('stores the id the app last asked to enter before it reloads, and none when there is none', () => {
    const store = memory();
    let seenAtReload: string | undefined;
    const reload = createReloader(
      store,
      () => (seenAtReload = store.map.get(RESUME_KEY)),
      () => 42,
    );
    void reload();
    expect(seenAtReload).toBe('42');
    expect(store.map.get(RELOADED_KEY)).toBe('1');

    const none = memory();
    void createReloader(
      none,
      () => undefined,
      () => undefined,
    )();
    expect(none.map.has(RESUME_KEY)).toBe(false);
    expect(none.map.get(RELOADED_KEY)).toBe('1');
  });

  it('clearReloadMark lets a later mismatch reload again', async () => {
    const store = memory();
    let reloads = 0;
    const reload = createReloader(
      store,
      () => reloads++,
      () => undefined,
    );
    void reload();
    clearReloadMark(store);
    expect(store.map.has(RELOADED_KEY)).toBe(false);
    void reload();
    expect(reloads).toBe(2);
  });
});

describe('consumeResume', () => {
  it('returns the stored id once: the key is removed first, so a second boot gets null', () => {
    const store = memory();
    store.map.set(RESUME_KEY, '42');
    expect(consumeResume(store)).toBe(42);
    expect(store.map.has(RESUME_KEY)).toBe(false);
    expect(consumeResume(store)).toBeNull();
  });

  it('drops a malformed value (and removes it) instead of entering anything', () => {
    for (const bad of ['abc', '-1', '1e3', '', '0', '1.5', ' 7', '99999999999999999999']) {
      const store = memory();
      store.map.set(RESUME_KEY, bad);
      expect(consumeResume(store), bad).toBeNull();
      expect(store.map.has(RESUME_KEY), bad).toBe(false);
    }
  });

  it('is null when nothing was stored (a plain reload boots at Title)', () => {
    expect(consumeResume(memory())).toBeNull();
  });
});
