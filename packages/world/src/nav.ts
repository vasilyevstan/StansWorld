import { WorldError } from './errors';
import { Nav, NAV_CELL_M, NAV_SIZE, type TerrainData } from './formats';
import { heightAt, onDeck } from './sample';

export type Blocker =
  | { kind: 'circle'; x: number; z: number; radius: number }
  | { kind: 'box'; centreX: number; centreZ: number; halfX: number; halfZ: number; yaw: number };

export interface NavParams {
  waterLevel: number;
  maxSlopeDeg?: number;
  wadeDepth?: number;
}

export const MAX_SLOPE_DEG = 35;
export const WADE_DEPTH_M = 0.5;

function inBlocker(b: Blocker, x: number, z: number): boolean {
  if (b.kind === 'circle') return Math.hypot(x - b.x, z - b.z) <= b.radius;
  return onDeck(
    { centreX: b.centreX, centreZ: b.centreZ, halfX: b.halfX, halfZ: b.halfZ, yaw: b.yaw, topY: 0 },
    x,
    z,
  );
}

// The underlying classification of every cell by its centre: blocker, then slope, then water depth.
// Decks are not part of it; they apply exactly, per point, in isWalkable.
export function buildNav(
  terrain: TerrainData,
  blockers: readonly Blocker[],
  params: NavParams,
): Uint8Array {
  const maxSlope = params.maxSlopeDeg ?? MAX_SLOPE_DEG;
  const wadeDepth = params.wadeDepth ?? WADE_DEPTH_M;
  if (
    !Number.isFinite(params.waterLevel) ||
    !Number.isFinite(maxSlope) ||
    !Number.isFinite(wadeDepth)
  ) {
    throw new WorldError('bad_argument', 'nav parameters must be finite');
  }
  if (maxSlope < 0 || maxSlope > MAX_SLOPE_DEG || wadeDepth < 0 || wadeDepth > WADE_DEPTH_M) {
    throw new WorldError('bad_argument', 'nav overrides may only be stricter than the plan limits');
  }
  const nav = new Uint8Array(NAV_SIZE * NAV_SIZE);
  const half = NAV_CELL_M / 2;
  for (let row = 0; row < NAV_SIZE; row++) {
    for (let col = 0; col < NAV_SIZE; col++) {
      const x = (col + 0.5) * NAV_CELL_M;
      const z = (row + 0.5) * NAV_CELL_M;
      let value: number = Nav.walkable;
      if (blockers.some((b) => inBlocker(b, x, z))) {
        value = Nav.blocked;
      } else {
        const gx = (heightAt(terrain, x + half, z) - heightAt(terrain, x - half, z)) / NAV_CELL_M;
        const gz = (heightAt(terrain, x, z + half) - heightAt(terrain, x, z - half)) / NAV_CELL_M;
        const slopeDeg = (Math.atan(Math.hypot(gx, gz)) * 180) / Math.PI;
        const depth = params.waterLevel - heightAt(terrain, x, z);
        if (slopeDeg > maxSlope) value = Nav.blocked;
        else if (depth > wadeDepth) value = Nav.blocked;
        else if (depth > 0) value = Nav.wade;
      }
      nav[row * NAV_SIZE + col] = value;
    }
  }
  return nav;
}
