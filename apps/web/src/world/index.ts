import { createTestWorld, loadWorld, worldHash, type TestWorldVariant } from '@stansworld/world';
import type { LoadedWorld } from '../net';

// The server runs the fixture world A until the real island arrives, and the fixture is
// deterministic: the client builds the same world itself, so no world file crosses HTTP.
export function loadFixtureWorld(variant: TestWorldVariant = 'a'): LoadedWorld {
  const files = createTestWorld(variant);
  return { world: loadWorld(files), hash: worldHash(files.terrain, files.decks, files.nav) };
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const RELOADED_KEY = 'stansworld.reloaded';

// The `reload()` dependency of the network client: a page reload, once. The mark survives the
// reload, so a server whose pack is still another one after it is a dead end (the promise
// rejects and the client shows "outdated") and never a reload loop. `clearReloadMark` runs when a
// session reaches the world.
export function createReloader(
  store: KeyValueStore,
  reloadPage: () => void,
): () => Promise<LoadedWorld> {
  return () => {
    if (store.getItem(RELOADED_KEY) !== null) {
      return Promise.reject(new Error('the world is still another one after a reload'));
    }
    store.setItem(RELOADED_KEY, '1');
    reloadPage();
    return new Promise<LoadedWorld>(() => undefined);
  };
}

export function clearReloadMark(store: KeyValueStore): void {
  store.removeItem(RELOADED_KEY);
}
