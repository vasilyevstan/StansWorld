import { describe, expect, it } from 'vitest';
import { createTestWorld, worldHash } from '@stansworld/world';
import { RELOADED_KEY, clearReloadMark, createReloader, loadFixtureWorld } from './index';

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
    const reload = createReloader(store, () => reloads++);
    let settled = false;
    void reload().then(
      () => (settled = true),
      () => (settled = true),
    );
    await Promise.resolve();
    expect(reloads).toBe(1);
    expect(store.map.get(RELOADED_KEY)).toBe('1');
    expect(settled).toBe(false);
    await expect(createReloader(store, () => reloads++)()).rejects.toThrow(/after a reload/);
    expect(reloads).toBe(1);
  });

  it('clearReloadMark lets a later mismatch reload again', async () => {
    const store = memory();
    let reloads = 0;
    const reload = createReloader(store, () => reloads++);
    void reload();
    clearReloadMark(store);
    expect(store.map.has(RELOADED_KEY)).toBe(false);
    void reload();
    expect(reloads).toBe(2);
  });
});
