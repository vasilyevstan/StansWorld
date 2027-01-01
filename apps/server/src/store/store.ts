import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { APPEARANCE_BYTES, U48_MAX, WORLD_SIZE_M } from '@stansworld/protocol';
import type { Clock } from '../clock';
import { isExpired } from '../expiry';
import { migrate } from './migrate';
import { MIGRATIONS, type Migration } from './schema';

export const CharacterState = { asleep: 0, awake: 1 } as const;
export type CharacterStateValue = (typeof CharacterState)[keyof typeof CharacterState];

export const THUMB_MAX_BYTES = 4096;

export interface CharacterRow {
  id: number;
  playerId: Uint8Array;
  name: string;
  appearance: Uint8Array;
  revision: number;
  x: number;
  z: number;
  heading: number;
  state: CharacterStateValue;
  createdAt: number;
  lastActiveAt: number;
}

export interface PlayerRow {
  id: Uint8Array;
  createdAt: number;
  lastSeenAt: number;
}

export interface Spawn {
  x: number;
  z: number;
  heading?: number;
}

// Called with the new id inside the creating transaction, so the position can derive from it.
export type SpawnFor = (characterId: number) => Spawn;

export interface NewCharacter {
  playerId: Uint8Array;
  name: string;
  appearance: Uint8Array;
  spawn: SpawnFor;
}

export interface CharacterEdit {
  name?: string;
  appearance?: Uint8Array;
}

export interface CheckpointRow {
  id: number;
  x: number;
  z: number;
  heading: number;
  lastActiveAt: number;
}

export type WakeResult =
  | { ok: true; character: CharacterRow }
  // Unknown, deleted, foreign or expired: the room answers BYE(unavailable).
  | { ok: false; reason: 'unavailable' }
  // Already awake: the room decides between takeover and busy.
  | { ok: false; reason: 'awake'; character: CharacterRow };

// Where and when one character falls asleep. `lastActiveAt` defaults to the store's clock.
export interface SleepAt extends Spawn {
  lastActiveAt?: number;
}

// One wake as a single transaction: the target character wakes at `position` and, when the player's
// other awake character was standing in its grace period, that one is put to sleep in the same commit.
export interface WakeRequest {
  playerId: Uint8Array;
  id: number;
  // The operation's single wall-clock sample (an integer below 2^48).
  now: number;
  position: { x: number; z: number; heading: number };
  retire?: { id: number; x: number; z: number; heading: number; lastActiveAt: number };
}

export type DeleteResult = 'deleted' | 'not_found' | 'awake';

export interface Store {
  readonly path: string;
  readonly worldEpochMs: number;
  readonly worldSeed: number;
  readonly schemaVersion: number;
  // Characters that were awake when a previous run died, put back to sleep at open.
  readonly recoveredAtBoot: number;

  getPlayer(id: Uint8Array): PlayerRow | undefined;
  createPlayer(id: Uint8Array): PlayerRow;
  touchPlayer(id: Uint8Array, at?: number): boolean;

  createCharacter(input: NewCharacter): CharacterRow;
  getCharacter(id: number): CharacterRow | undefined;
  listCharacters(playerId: Uint8Array): CharacterRow[];
  // Every sleeping character, by id (the room's sleeper index is built from it at boot).
  listAsleep(): CharacterRow[];
  // Edits a name and/or look. The revision grows in the same transaction, only when something
  // actually changes; last_active_at is left alone unless `activeAt` is given (an awake edit).
  updateCharacter(id: number, edit: CharacterEdit, activeAt?: number): CharacterRow | undefined;
  deleteAsleepCharacter(playerId: Uint8Array, id: number): DeleteResult;

  putThumb(characterId: number, webp: Uint8Array): boolean;
  getThumb(characterId: number): Uint8Array | undefined;

  wakeCharacter(playerId: Uint8Array, id: number): WakeResult;
  // All-or-nothing: on any failure nothing is written and the error is thrown.
  wakeAtomic(request: WakeRequest): WakeResult;
  sleepCharacter(id: number, at: SleepAt): boolean;
  checkpointAwake(rows: readonly CheckpointRow[]): number;
  removeAsleepWhere(expired: (lastActiveAt: number) => boolean): number[];

  close(): void;
}

export interface OpenStoreOptions {
  clock: Clock;
  // Used by the wake path to refuse an expired character.
  ttlMs: number;
  log?: (message: string) => void;
  migrations?: readonly Migration[];
}

type Row = Record<string, unknown>;

const copyBytes = (value: unknown): Uint8Array => Uint8Array.from(value as Uint8Array);

function toCharacter(row: Row): CharacterRow {
  return {
    id: row.id as number,
    playerId: copyBytes(row.player_id),
    name: row.name as string,
    appearance: copyBytes(row.appearance),
    revision: row.revision as number,
    x: row.x as number,
    z: row.z as number,
    heading: row.heading as number,
    state: row.state as CharacterStateValue,
    createdAt: row.created_at as number,
    lastActiveAt: row.last_active_at as number,
  };
}

function checkPosition(x: number, z: number, heading: number): void {
  if (!Number.isFinite(x) || x < 0 || x >= WORLD_SIZE_M)
    throw new RangeError(`x ${x} is outside the world`);
  if (!Number.isFinite(z) || z < 0 || z >= WORLD_SIZE_M)
    throw new RangeError(`z ${z} is outside the world`);
  if (!Number.isInteger(heading) || heading < 0 || heading > 255) {
    throw new RangeError(`heading ${heading} is not a byte`);
  }
}

// Every persisted time is a whole millisecond count that fits the wire's u48.
function checkTime(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 0 || value > U48_MAX) {
    throw new RangeError(`${what} ${value} is not a whole number of ms below 2^48`);
  }
  return value;
}

function checkAppearance(bytes: Uint8Array): void {
  if (bytes.length !== APPEARANCE_BYTES) {
    throw new RangeError(`appearance must be ${APPEARANCE_BYTES} bytes, got ${bytes.length}`);
  }
}

export function openStore(path: string, options: OpenStoreOptions): Store {
  const { clock, ttlMs, log = console.log, migrations = MIGRATIONS } = options;
  const hadFile = existsSync(path);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const version = migrate(db, path, migrations, { now: clock.now() }, { hadFile, log });
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');

    const get = (sql: string, ...params: (string | number | Uint8Array)[]) =>
      db.prepare(sql).get(...params) as Row | undefined;
    const all = (sql: string, ...params: (string | number | Uint8Array)[]) =>
      db.prepare(sql).all(...params) as Row[];
    const run = (sql: string, ...params: (string | number | Uint8Array)[]) =>
      db.prepare(sql).run(...params);

    const transaction = <T>(fn: () => T): T => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    };

    const metaValue = (key: string): number => {
      const row = get('SELECT value FROM meta WHERE key = ?', key);
      const n = Number(row?.value);
      if (!row || !Number.isFinite(n))
        throw new Error(`database meta "${key}" is missing or invalid`);
      return n;
    };

    const readCharacter = (id: number): CharacterRow | undefined => {
      const row = get('SELECT * FROM characters WHERE id = ?', id);
      return row && toCharacter(row);
    };

    // Crash recovery: whatever was awake when the process died sleeps where it was last saved.
    // last_active_at is not touched, so a crash never extends the TTL.
    const recoveredAtBoot = Number(run('UPDATE characters SET state = 0 WHERE state = 1').changes);
    if (recoveredAtBoot > 0)
      log(`store: ${recoveredAtBoot} awake character(s) put to sleep after a crash`);

    return {
      path,
      worldEpochMs: metaValue('world_epoch_ms'),
      worldSeed: metaValue('world_seed'),
      schemaVersion: version,
      recoveredAtBoot,

      getPlayer(id) {
        const row = get('SELECT * FROM players WHERE id = ?', id);
        return (
          row && {
            id: copyBytes(row.id),
            createdAt: row.created_at as number,
            lastSeenAt: row.last_seen_at as number,
          }
        );
      },

      createPlayer(id) {
        const now = clock.now();
        run('INSERT INTO players (id, created_at, last_seen_at) VALUES (?, ?, ?)', id, now, now);
        return { id: Uint8Array.from(id), createdAt: now, lastSeenAt: now };
      },

      touchPlayer(id, at) {
        const now = checkTime(at ?? clock.now(), 'time');
        return Number(run('UPDATE players SET last_seen_at = ? WHERE id = ?', now, id).changes) > 0;
      },

      createCharacter({ playerId, name, appearance, spawn }) {
        checkAppearance(appearance);
        return transaction(() => {
          const now = clock.now();
          const inserted = run(
            `INSERT INTO characters (player_id, name, appearance, revision, x, z, heading, state, created_at, last_active_at)
             VALUES (?, ?, ?, 1, 0, 0, 0, 0, ?, ?)`,
            playerId,
            name,
            appearance,
            now,
            now,
          );
          const id = Number(inserted.lastInsertRowid);
          const { x, z, heading = 0 } = spawn(id);
          checkPosition(x, z, heading);
          run('UPDATE characters SET x = ?, z = ?, heading = ? WHERE id = ?', x, z, heading, id);
          return readCharacter(id)!;
        });
      },

      getCharacter: readCharacter,

      listCharacters(playerId) {
        return all('SELECT * FROM characters WHERE player_id = ? ORDER BY id', playerId).map(
          toCharacter,
        );
      },

      listAsleep() {
        return all('SELECT * FROM characters WHERE state = 0 ORDER BY id').map(toCharacter);
      },

      updateCharacter(id, edit, activeAt) {
        if (edit.appearance) checkAppearance(edit.appearance);
        return transaction(() => {
          const current = readCharacter(id);
          if (!current) return undefined;
          const nameChanged = edit.name !== undefined && edit.name !== current.name;
          const lookChanged =
            edit.appearance !== undefined &&
            Buffer.compare(edit.appearance, current.appearance) !== 0;
          if (nameChanged || lookChanged) {
            run(
              'UPDATE characters SET name = ?, appearance = ?, revision = revision + 1 WHERE id = ?',
              nameChanged ? edit.name! : current.name,
              lookChanged ? edit.appearance! : current.appearance,
              id,
            );
            // A thumbnail shows the look only; a new look makes the stored one stale.
            if (lookChanged) run('DELETE FROM thumbs WHERE character_id = ?', id);
          }
          if (activeAt !== undefined) {
            checkTime(activeAt, 'last_active_at');
            run('UPDATE characters SET last_active_at = ? WHERE id = ?', activeAt, id);
          }
          return readCharacter(id);
        });
      },

      deleteAsleepCharacter(playerId, id) {
        return transaction(() => {
          const row = readCharacter(id);
          if (!row || Buffer.compare(row.playerId, playerId) !== 0) return 'not_found';
          if (row.state !== CharacterState.asleep) return 'awake';
          run('DELETE FROM characters WHERE id = ?', id);
          return 'deleted';
        });
      },

      putThumb(characterId, webp) {
        if (webp.length > THUMB_MAX_BYTES)
          throw new RangeError(`thumbnail over ${THUMB_MAX_BYTES} bytes`);
        return transaction(() => {
          if (!readCharacter(characterId)) return false;
          run(
            'INSERT OR REPLACE INTO thumbs (character_id, webp) VALUES (?, ?)',
            characterId,
            webp,
          );
          return true;
        });
      },

      getThumb(characterId) {
        const row = get('SELECT webp FROM thumbs WHERE character_id = ?', characterId);
        return row && copyBytes(row.webp);
      },

      wakeCharacter(playerId, id) {
        return transaction(() => {
          const row = readCharacter(id);
          if (!row || Buffer.compare(row.playerId, playerId) !== 0)
            return { ok: false, reason: 'unavailable' };
          const now = clock.now();
          if (row.state === CharacterState.awake)
            return { ok: false, reason: 'awake', character: row };
          if (isExpired(now, row.lastActiveAt, ttlMs)) return { ok: false, reason: 'unavailable' };
          run('UPDATE characters SET state = 1, last_active_at = ? WHERE id = ?', now, id);
          return { ok: true, character: readCharacter(id)! };
        });
      },

      wakeAtomic({ playerId, id, now, position, retire }) {
        checkTime(now, 'time');
        checkPosition(position.x, position.z, position.heading);
        if (retire) {
          checkPosition(retire.x, retire.z, retire.heading);
          checkTime(retire.lastActiveAt, 'last_active_at');
        }
        return transaction(() => {
          const row = readCharacter(id);
          if (!row || Buffer.compare(row.playerId, playerId) !== 0)
            return { ok: false, reason: 'unavailable' };
          if (row.state === CharacterState.awake)
            return { ok: false, reason: 'awake', character: row };
          if (isExpired(now, row.lastActiveAt, ttlMs)) return { ok: false, reason: 'unavailable' };
          if (retire) {
            run(
              'UPDATE characters SET state = 0, x = ?, z = ?, heading = ?, last_active_at = ? WHERE id = ? AND state = 1 AND player_id = ?',
              retire.x,
              retire.z,
              retire.heading,
              retire.lastActiveAt,
              retire.id,
              playerId,
            );
          }
          run(
            'UPDATE characters SET state = 1, x = ?, z = ?, heading = ?, last_active_at = ? WHERE id = ?',
            position.x,
            position.z,
            position.heading,
            now,
            id,
          );
          run('UPDATE players SET last_seen_at = ? WHERE id = ?', now, playerId);
          return { ok: true, character: readCharacter(id)! };
        });
      },

      sleepCharacter(id, at) {
        const { x, z, heading = 0 } = at;
        checkPosition(x, z, heading);
        const lastActiveAt = checkTime(at.lastActiveAt ?? clock.now(), 'last_active_at');
        const result = run(
          'UPDATE characters SET state = 0, x = ?, z = ?, heading = ?, last_active_at = ? WHERE id = ? AND state = 1',
          x,
          z,
          heading,
          lastActiveAt,
          id,
        );
        return Number(result.changes) > 0;
      },

      checkpointAwake(rows) {
        for (const row of rows) {
          checkPosition(row.x, row.z, row.heading);
          checkTime(row.lastActiveAt, 'last_active_at');
        }
        return transaction(() => {
          let written = 0;
          const update = db.prepare(
            'UPDATE characters SET x = ?, z = ?, heading = ?, last_active_at = ? WHERE id = ? AND state = 1',
          );
          for (const row of rows) {
            written += Number(
              update.run(row.x, row.z, row.heading, row.lastActiveAt, row.id).changes,
            );
          }
          return written;
        });
      },

      removeAsleepWhere(expired) {
        return transaction(() => {
          const ids = all('SELECT id, last_active_at FROM characters WHERE state = 0 ORDER BY id')
            .filter((row) => expired(row.last_active_at as number))
            .map((row) => row.id as number);
          const remove = db.prepare('DELETE FROM characters WHERE id = ? AND state = 0');
          for (const id of ids) remove.run(id);
          return ids;
        });
      },

      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
