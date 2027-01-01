import { copyFileSync, existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { Migration, MigrationContext } from './schema';

export function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  return row.user_version;
}

function freeBackupPath(path: string, version: number): string {
  const base = `${path}.bak-v${version}`;
  if (!existsSync(base)) return base;
  for (let n = 1; ; n++) {
    const candidate = `${base}-${n}`;
    if (!existsSync(candidate)) return candidate;
  }
}

export interface MigrateOptions {
  // False when the file did not exist before it was opened: there is nothing to copy.
  hadFile: boolean;
  log?: (message: string) => void;
}

// Brings the database to migrations.length. Before every step the file is copied to
// `<path>.bak-v<from>` (after a WAL checkpoint, so the copy is complete). A database from a newer
// build is refused rather than opened.
export function migrate(
  db: DatabaseSync,
  path: string,
  migrations: readonly Migration[],
  ctx: MigrationContext,
  options: MigrateOptions,
): number {
  const target = migrations.length;
  let version = readUserVersion(db);
  if (version > target) {
    throw new Error(`database schema v${version} is newer than this server (v${target})`);
  }
  let hadFile = options.hadFile;
  while (version < target) {
    if (hadFile) {
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
      if (checkpoint.busy !== 0) {
        throw new Error(
          'cannot back up the database before migrating: the WAL checkpoint is blocked by another connection',
        );
      }
      const backup = freeBackupPath(path, version);
      copyFileSync(path, backup);
      options.log?.(`migrating schema v${version} -> v${version + 1}; backup at ${backup}`);
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      migrations[version](db, ctx);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    version += 1;
    hadFile = true;
  }
  return version;
}
