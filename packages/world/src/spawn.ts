import { dequantise, quantise } from '@stansworld/protocol';
import { WorldError } from './errors';
import { NAV_CELL_M, NAV_SIZE } from './formats';
import { insideWorld, isWalkable, type World } from './sample';

export interface Point {
  x: number;
  z: number;
}

export const SPAWN_RING_MIN_M = 2;
export const SPAWN_RING_MAX_M = 4;
export const SPAWN_ANGLE_TRIES = 16;

function checkPoint(p: Point): void {
  if (!Number.isFinite(p.x) || !Number.isFinite(p.z)) {
    throw new WorldError('bad_argument', 'position is not finite');
  }
}

// The position must be inside the world (a saved position always is). A walkable position is
// returned unchanged. Otherwise the result is the centre of the nearest walkable 2 m cell
// (distance to the centre, ties by lowest row, then lowest column).
export function wakeSpot(world: World, position: Point): Point {
  checkPoint(position);
  if (!insideWorld(position.x, position.z)) {
    throw new WorldError('bad_argument', 'position is outside the world');
  }
  if (isWalkable(world, position.x, position.z)) return { x: position.x, z: position.z };

  const last = NAV_SIZE - 1;
  const row0 = Math.min(last, Math.max(0, Math.floor(position.z / NAV_CELL_M)));
  const col0 = Math.min(last, Math.max(0, Math.floor(position.x / NAV_CELL_M)));
  let best: { d2: number; row: number; col: number } | undefined;

  const consider = (row: number, col: number): void => {
    if (row < 0 || row > last || col < 0 || col > last) return;
    const cx = (col + 0.5) * NAV_CELL_M;
    const cz = (row + 0.5) * NAV_CELL_M;
    if (!isWalkable(world, cx, cz)) return;
    const d2 = (cx - position.x) ** 2 + (cz - position.z) ** 2;
    if (
      !best ||
      d2 < best.d2 ||
      (d2 === best.d2 && (row < best.row || (row === best.row && col < best.col)))
    ) {
      best = { d2, row, col };
    }
  };

  for (let k = 0; k <= last; k++) {
    for (let row = row0 - k; row <= row0 + k; row++) {
      if (Math.abs(row - row0) === k) {
        for (let col = col0 - k; col <= col0 + k; col++) consider(row, col);
      } else {
        consider(row, col0 - k);
        consider(row, col0 + k);
      }
    }
    // Every unseen cell is at least 2k + 1 m away.
    if (best && best.d2 < (2 * k + 1) ** 2) break;
  }
  if (!best) throw new WorldError('no_walkable', 'the world has no walkable cell');
  return { x: (best.col + 0.5) * NAV_CELL_M, z: (best.row + 0.5) * NAV_CELL_M };
}

function mix32(v: number): number {
  let h = v >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// A deterministic spot 2 to 4 m from the capsule (measured after snapping), on the 1/64 m wire grid,
// on a walkable point. The id picks an angle and a radius; a candidate outside the world, off the
// ring after snapping or not walkable gives way to the next of 16 evenly spaced angles.
export function spawnPosition(world: World, capsule: Point, characterId: number): Point {
  checkPoint(capsule);
  if (!Number.isSafeInteger(characterId) || characterId < 0) {
    throw new WorldError('bad_argument', 'characterId must be a non-negative integer');
  }
  const lo = mix32(characterId);
  const hi = mix32(Math.floor(characterId / 2 ** 32) ^ 0x9e3779b9);
  const angle0 = (mix32(lo ^ Math.imul(hi, 31)) / 2 ** 32) * 2 * Math.PI;
  const radius =
    SPAWN_RING_MIN_M +
    (mix32(lo + 0x7f4a7c15 + hi) / 2 ** 32) * (SPAWN_RING_MAX_M - SPAWN_RING_MIN_M);
  for (let i = 0; i < SPAWN_ANGLE_TRIES; i++) {
    const angle = angle0 + (i * 2 * Math.PI) / SPAWN_ANGLE_TRIES;
    const rawX = capsule.x + Math.cos(angle) * radius;
    const rawZ = capsule.z + Math.sin(angle) * radius;
    // quantise clamps, so a candidate outside the world is skipped rather than snapped.
    if (!insideWorld(rawX, rawZ)) continue;
    const x = dequantise(quantise(rawX));
    const z = dequantise(quantise(rawZ));
    const snapped = Math.hypot(x - capsule.x, z - capsule.z);
    if (snapped < SPAWN_RING_MIN_M || snapped > SPAWN_RING_MAX_M) continue;
    if (isWalkable(world, x, z)) return { x, z };
  }
  throw new WorldError('no_walkable', 'no walkable spot in the spawn ring');
}
