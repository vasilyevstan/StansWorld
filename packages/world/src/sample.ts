import { WORLD_SIZE_M } from '@stansworld/protocol';
import { WorldError } from './errors';
import {
  Nav,
  NAV_CELL_M,
  NAV_SIZE,
  TERRAIN_SPACING_M,
  parseDecks,
  parseNav,
  parseTerrain,
  type Deck,
  type TerrainData,
} from './formats';

export interface World {
  terrain: TerrainData;
  decks: readonly Deck[];
  nav: Uint8Array;
}

export interface WorldFiles {
  terrain: Uint8Array;
  decks: Uint8Array;
  nav: Uint8Array;
}

export function loadWorld(files: WorldFiles): World {
  return {
    terrain: parseTerrain(files.terrain),
    decks: parseDecks(files.decks),
    nav: parseNav(files.nav),
  };
}

export function insideWorld(x: number, z: number): boolean {
  return x >= 0 && x < WORLD_SIZE_M && z >= 0 && z < WORLD_SIZE_M;
}

// Bilinear terrain height. Positions outside the world clamp to the nearest edge sample.
export function heightAt(terrain: TerrainData, x: number, z: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(z)) {
    throw new WorldError('bad_argument', 'position is not finite');
  }
  const last = terrain.width - 1;
  const gx = Math.min(last, Math.max(0, x / TERRAIN_SPACING_M));
  const gz = Math.min(terrain.height - 1, Math.max(0, z / TERRAIN_SPACING_M));
  const ix = Math.min(last - 1, Math.floor(gx));
  const iz = Math.min(terrain.height - 2, Math.floor(gz));
  const fx = gx - ix;
  const fz = gz - iz;
  const s = terrain.samples;
  const w = terrain.width;
  const a = s[iz * w + ix];
  const b = s[iz * w + ix + 1];
  const c = s[(iz + 1) * w + ix];
  const d = s[(iz + 1) * w + ix + 1];
  const v = a * (1 - fx) * (1 - fz) + b * fx * (1 - fz) + c * (1 - fx) * fz + d * fx * fz;
  return terrain.minY + (v / 65535) * (terrain.maxY - terrain.minY);
}

export function onDeck(deck: Deck, x: number, z: number): boolean {
  const dx = x - deck.centreX;
  const dz = z - deck.centreZ;
  const cos = Math.cos(deck.yaw);
  const sin = Math.sin(deck.yaw);
  const lx = dx * cos + dz * sin;
  const lz = -dx * sin + dz * cos;
  return Math.abs(lx) <= deck.halfX && Math.abs(lz) <= deck.halfZ;
}

// The highest top among the decks that contain the point, or undefined.
export function deckTopAt(decks: readonly Deck[], x: number, z: number): number | undefined {
  let top: number | undefined;
  for (const deck of decks) {
    if (onDeck(deck, x, z) && (top === undefined || deck.topY > top)) top = deck.topY;
  }
  return top;
}

// The shared walking surface: the top of the deck under the point, else the terrain height.
export function groundY(world: World, x: number, z: number): number {
  return deckTopAt(world.decks, x, z) ?? heightAt(world.terrain, x, z);
}

// Nav byte of the 2 m cell (floor(x / 2), floor(z / 2)); outside the world is blocked.
export function navAt(nav: Uint8Array, x: number, z: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(z) || !insideWorld(x, z)) return Nav.blocked;
  const col = Math.floor(x / NAV_CELL_M);
  const row = Math.floor(z / NAV_CELL_M);
  return nav[row * NAV_SIZE + col];
}

// Deck precedence: a point inside a deck footprint (exact geometry) is walkable whatever the nav
// byte says; every other point is walkable unless its nav cell is blocked (wade cells count).
export function isWalkable(world: World, x: number, z: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(z) || !insideWorld(x, z)) return false;
  if (deckTopAt(world.decks, x, z) !== undefined) return true;
  return navAt(world.nav, x, z) !== Nav.blocked;
}
