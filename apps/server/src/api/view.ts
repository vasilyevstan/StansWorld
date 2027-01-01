import { encodeAppearance, renderableAppearance, type Catalog } from '@stansworld/characters';
import { CharacterState, type CharacterRow } from '../store';
import { isExpired } from '../expiry';

export interface CharacterJson {
  id: number;
  name: string;
  appearance: string;
  revision: number;
  state: 'asleep' | 'awake';
  x: number;
  z: number;
  lastActiveAt: number;
  expiresAt: number | null;
}

// A stored look that no longer validates is shown as its archetype preset (plan 7.3).
export function characterJson(row: CharacterRow, catalog: Catalog, ttlMs: number): CharacterJson {
  const awake = row.state === CharacterState.awake;
  return {
    id: row.id,
    name: row.name,
    appearance: Buffer.from(
      encodeAppearance(renderableAppearance(catalog, row.appearance)),
    ).toString('base64url'),
    revision: row.revision,
    state: awake ? 'awake' : 'asleep',
    x: row.x,
    z: row.z,
    lastActiveAt: row.lastActiveAt,
    // An awake character is never deleted, so it has no expiry.
    expiresAt: awake ? null : row.lastActiveAt + ttlMs,
  };
}

// Asleep and past the TTL: gone for every caller, even before the hourly purge removes the row.
export function isGone(row: CharacterRow, now: number, ttlMs: number): boolean {
  return row.state === CharacterState.asleep && isExpired(now, row.lastActiveAt, ttlMs);
}
