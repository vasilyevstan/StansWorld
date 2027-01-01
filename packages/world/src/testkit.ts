import { createTestWorld } from './fixture';
import { writeDecks, type Deck } from './formats';
import { buildNav, type Blocker } from './nav';
import { loadWorld, type World } from './sample';

// Test-only helpers (not exported from the package).

export function fixtureWorld(variant: 'a' | 'b' = 'a'): World {
  return loadWorld(createTestWorld(variant));
}

// Decks narrower than a 2 m nav cell over the fixture's deep water (ground -3 m at z = 500).
// Their x range is 298.5 to 299.5, and the centre of nav cell 149 (x 298 to 300) is on the deck.
export const NARROW_DECK: Deck = {
  centreX: 299,
  centreZ: 500,
  halfX: 0.5,
  halfZ: 15,
  yaw: 0,
  topY: 2.5,
};
// The same kind of deck turned by 45 degrees around the centre (301, 501) of a cell.
export const YAWED_DECK: Deck = {
  centreX: 301,
  centreZ: 501,
  halfX: 0.5,
  halfZ: 12,
  yaw: Math.PI / 4,
  topY: 2.5,
};
// A blocker that covers the narrow deck and the cells around it.
export const BLOCKER_UNDER_DECK: Blocker = { kind: 'circle', x: 299, z: 500, radius: 4 };

// The fixture terrain with a custom deck list and blockers and no other features.
export function worldWith(decks: Deck[], blockers: Blocker[] = []): World {
  const base = createTestWorld('a');
  const terrain = loadWorld(base).terrain;
  const nav = buildNav(terrain, blockers, { waterLevel: 0 });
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
