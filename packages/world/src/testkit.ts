import { createTestWorld } from './fixture';
import { writeDecks, type Deck } from './formats';
import { buildNav, type Blocker } from './nav';
import { loadWorld, type World } from './sample';

// Test-only helpers (not exported from the package).

export function fixtureWorld(variant: 'a' | 'b' = 'a'): World {
  return loadWorld(createTestWorld(variant));
}

// The fixture terrain with a custom deck list and blockers and no other features.
export function worldWith(decks: Deck[], blockers: Blocker[] = []): World {
  const base = createTestWorld('a');
  const terrain = loadWorld(base).terrain;
  const nav = buildNav(terrain, decks, blockers, { waterLevel: 0 });
  return loadWorld({ terrain: base.terrain, decks: writeDecks(decks), nav });
}

// Mulberry32: a small seeded PRNG so fuzz runs are reproducible.
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
