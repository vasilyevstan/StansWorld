import { removalText } from './countdown';
import type { RosterCharacter } from './api';

export interface RosterRow {
  id: number;
  name: string;
  status: 'awake' | 'asleep';
  removal: string | undefined;
}

// Most recently active first, ties by id.
export function rosterRows(
  characters: readonly RosterCharacter[],
  serverNowMs: number,
): RosterRow[] {
  return [...characters]
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.id - b.id)
    .map((c) => ({
      id: c.id,
      name: c.name,
      status: c.state,
      removal: removalText(c.expiresAt, serverNowMs),
    }));
}
