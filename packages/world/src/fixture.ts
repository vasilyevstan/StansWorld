import { WorldError } from './errors';
import { buildNav, type Blocker } from './nav';
import {
  heightsToTerrain,
  TERRAIN_SIZE,
  TERRAIN_SPACING_M,
  writeDecks,
  writeTerrain,
  type Deck,
} from './formats';
import type { Point } from './spawn';

export type TestWorldVariant = 'a' | 'b';

export const TEST_WATER_LEVEL = 0;
export const TEST_BED_Y = -3;
export const TEST_CAPSULE_RADIUS_M = 1.5;

export interface TestWorld {
  terrain: Uint8Array;
  decks: Uint8Array;
  nav: Uint8Array;
  capsule: Point;
  layout: {
    groundY: number;
    // The deep water strip spans this z range (metres), across the whole world in x.
    waterZ: readonly [number, number];
    wall: Extract<Blocker, { kind: 'box' }>;
    jetty: Deck;
  };
}

const VARIANTS = {
  a: {
    groundY: 2,
    waterZ: [480, 520],
    wall: { kind: 'box', centreX: 202, centreZ: 250, halfX: 2, halfZ: 150, yaw: 0 },
    jetty: { centreX: 300, centreZ: 492, halfX: 2.5, halfZ: 20, yaw: 0, topY: 2.5 },
    capsule: { x: 100, z: 300 },
  },
  b: {
    groundY: 3,
    waterZ: [560, 600],
    wall: { kind: 'box', centreX: 410, centreZ: 250, halfX: 3, halfZ: 120, yaw: 0 },
    jetty: { centreX: 340, centreZ: 572, halfX: 2.5, halfZ: 20, yaw: 0, topY: 3.5 },
    capsule: { x: 140, z: 300 },
  },
} as const;

// Deterministic 1024 m fixture: flat ground, a water strip whose shore ramps from wade depth to
// deep water, a wall of blocked cells, a jetty reaching part way across the strip, and the capsule.
export function createTestWorld(variant: TestWorldVariant): TestWorld {
  if (variant !== 'a' && variant !== 'b') {
    throw new WorldError('bad_argument', `unknown test world variant ${String(variant)}`);
  }
  const v = VARIANTS[variant];
  const [z0, z1] = v.waterZ;
  const heights = new Float64Array(TERRAIN_SIZE * TERRAIN_SIZE);
  for (let j = 0; j < TERRAIN_SIZE; j++) {
    const z = j * TERRAIN_SPACING_M;
    const d = Math.min(z - z0, z1 - z);
    const h = d <= 0 ? v.groundY : Math.max(TEST_BED_Y, v.groundY - 0.5 * d);
    heights.fill(h, j * TERRAIN_SIZE, (j + 1) * TERRAIN_SIZE);
  }
  const terrain = heightsToTerrain(heights);
  const jetty: Deck = { ...v.jetty };
  const wall: Extract<Blocker, { kind: 'box' }> = { ...v.wall };
  const nav = buildNav(
    terrain,
    [wall, { kind: 'circle', x: v.capsule.x, z: v.capsule.z, radius: TEST_CAPSULE_RADIUS_M }],
    { waterLevel: TEST_WATER_LEVEL },
  );
  return {
    terrain: writeTerrain(terrain),
    decks: writeDecks([jetty]),
    nav,
    capsule: { ...v.capsule },
    layout: { groundY: v.groundY, waterZ: [z0, z1], wall, jetty },
  };
}
