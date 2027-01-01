import { randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { TIME_SCALE } from '@stansworld/world';

// The world begins on spring day 1 at 09:00 (world seconds since the start of day 1).
export const WORLD_START_WORLD_SECONDS = 9 * 3600;

// worldSeconds(now, epoch) = (now - epoch) * TIME_SCALE / 1000, so this epoch puts `now` at 09:00.
export function epochForWorldStart(nowMs: number): number {
  return nowMs - (WORLD_START_WORLD_SECONDS * 1000) / TIME_SCALE;
}

export interface MigrationContext {
  now: number;
}

// Step i upgrades user_version i to i + 1. Each step runs in one transaction with the version bump.
export type Migration = (db: DatabaseSync, ctx: MigrationContext) => void;

const SCHEMA_V1 = `
CREATE TABLE players (
  id BLOB PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE characters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id BLOB NOT NULL REFERENCES players(id),
  name TEXT NOT NULL,
  appearance BLOB NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  x REAL NOT NULL,
  z REAL NOT NULL,
  heading INTEGER NOT NULL DEFAULT 0,
  state INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL
);
CREATE INDEX characters_player ON characters (player_id);
CREATE INDEX characters_state_active ON characters (state, last_active_at);
CREATE TABLE thumbs (
  character_id INTEGER PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
  webp BLOB NOT NULL
);
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export const MIGRATIONS: readonly Migration[] = [
  (db, ctx) => {
    db.exec(SCHEMA_V1);
    const put = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    put.run('schema_version', '1');
    put.run('world_epoch_ms', String(epochForWorldStart(ctx.now)));
    put.run('world_seed', String(randomInt(0, 2 ** 32)));
  },
];

export const CURRENT_SCHEMA_VERSION = MIGRATIONS.length;
