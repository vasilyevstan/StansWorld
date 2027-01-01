import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TIME_SCALE, worldSeconds } from '@stansworld/world';
import { TestClock } from '../clock';
import { INACTIVE_TTL_MS } from '../expiry';
import { makeTempDir, type TempDir } from '../testing';
import {
  CURRENT_SCHEMA_VERSION,
  epochForWorldStart,
  openStore,
  readUserVersion,
  MIGRATIONS,
} from '.';
import type { Store } from '.';

const DAY = 24 * 3_600_000;
const look = (n = 1) => Uint8Array.from({ length: 24 }, (_, i) => (i === 1 ? n : 0));
const spawn = () => ({ x: 512, z: 512, heading: 3 });

let tmp: TempDir;
let clock: TestClock;
const open = (path: string, ttlMs = INACTIVE_TTL_MS) =>
  openStore(path, { clock, ttlMs, log: () => {} });

beforeEach(() => {
  tmp = makeTempDir();
  clock = new TestClock();
});
afterEach(() => tmp.remove());

function newPlayer(store: Store, byte = 1): Uint8Array {
  const id = new Uint8Array(32).fill(byte);
  store.createPlayer(id);
  return id;
}

describe('migrations', () => {
  it('upgrades an empty file at user_version 0 to the current schema, copying it first', () => {
    const path = tmp.file('db.sqlite');
    new DatabaseSync(path).close(); // an empty file at version 0
    expect(existsSync(path)).toBe(true);
    const store = open(path);
    expect(store.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    store.close();

    expect(existsSync(`${path}.bak-v0`)).toBe(true);
    const backup = new DatabaseSync(`${path}.bak-v0`);
    expect(readUserVersion(backup)).toBe(0);
    expect(
      backup.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get(),
    ).toEqual({ n: 0 });
    backup.close();

    const db = new DatabaseSync(path);
    expect(readUserVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all();
    expect(tables.map((t) => t.name)).toEqual(
      expect.arrayContaining(['characters', 'meta', 'players', 'sqlite_sequence', 'thumbs']),
    );
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    db.close();
  });

  it('makes no backup for a file that did not exist', () => {
    const path = tmp.file('db.sqlite');
    open(path).close();
    expect(readdirSync(tmp.dir).filter((name) => name.includes('.bak'))).toEqual([]);
  });

  it('opens a current file unchanged, with no backup and the same data', () => {
    const path = tmp.file('db.sqlite');
    const first = open(path);
    const player = newPlayer(first);
    const created = first.createCharacter({
      playerId: player,
      name: 'Ada',
      appearance: look(),
      spawn,
    });
    const { worldEpochMs, worldSeed } = first;
    first.close();

    const second = open(path);
    expect(second.getCharacter(created.id)).toEqual(created);
    expect([second.worldEpochMs, second.worldSeed]).toEqual([worldEpochMs, worldSeed]);
    second.close();
    expect(readdirSync(tmp.dir).filter((name) => name.includes('.bak'))).toEqual([]);
  });

  it('copies a populated file before a later migration and migrates it atomically', () => {
    const path = tmp.file('db.sqlite');
    const v1 = open(path);
    const player = newPlayer(v1);
    v1.createCharacter({ playerId: player, name: 'Ada', appearance: look(), spawn });
    v1.close();

    const addColumn = (db: DatabaseSync) => {
      db.exec('ALTER TABLE characters ADD COLUMN note TEXT');
      db.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
    };
    const v2 = openStore(path, {
      clock,
      ttlMs: INACTIVE_TTL_MS,
      log: () => {},
      migrations: [...MIGRATIONS, addColumn],
    });
    expect(v2.schemaVersion).toBe(2);
    v2.close();

    const backup = new DatabaseSync(`${path}.bak-v1`);
    expect(readUserVersion(backup)).toBe(1);
    expect(backup.prepare('SELECT name FROM characters').all()).toEqual([{ name: 'Ada' }]);
    expect(() => backup.prepare('SELECT note FROM characters').all()).toThrow();
    backup.close();

    const failing = () => {
      throw new Error('boom');
    };
    expect(() =>
      openStore(path, {
        clock,
        ttlMs: INACTIVE_TTL_MS,
        log: () => {},
        migrations: [...MIGRATIONS, addColumn, failing],
      }),
    ).toThrow('boom');
    const db = new DatabaseSync(path);
    expect(readUserVersion(db)).toBe(2);
    db.close();
  });

  it('has the backup, equal to the pre-migration database, before the step starts', () => {
    const path = tmp.file('db.sqlite');
    const v1 = open(path);
    newPlayer(v1);
    v1.close();
    const before = readFileSync(path);

    let checked = false;
    const guard = () => {
      const backup = `${path}.bak-v1`;
      expect(existsSync(backup)).toBe(true);
      expect(readFileSync(backup).equals(before)).toBe(true);
      checked = true;
    };
    openStore(path, {
      clock,
      ttlMs: INACTIVE_TTL_MS,
      log: () => {},
      migrations: [...MIGRATIONS, guard],
    }).close();
    expect(checked).toBe(true);
  });

  it('aborts before backing up or migrating when the WAL checkpoint is blocked', () => {
    const path = tmp.file('db.sqlite');
    const v1 = open(path);
    newPlayer(v1, 1);
    v1.close();

    // A reader pinned to an old snapshot while newer rows are committed blocks TRUNCATE.
    const reader = new DatabaseSync(path);
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) AS n FROM players').get();
    const writer = new DatabaseSync(path);
    writer
      .prepare('INSERT INTO players (id, created_at, last_seen_at) VALUES (?, 1, 1)')
      .run(new Uint8Array(32).fill(9));
    writer.close();

    let stepRan = false;
    expect(() =>
      openStore(path, {
        clock,
        ttlMs: INACTIVE_TTL_MS,
        log: () => {},
        migrations: [
          ...MIGRATIONS,
          () => {
            stepRan = true;
          },
        ],
      }),
    ).toThrow(/checkpoint is blocked/);
    expect(stepRan).toBe(false);
    expect(readdirSync(tmp.dir).filter((name) => name.includes('.bak'))).toEqual([]);

    reader.exec('COMMIT');
    const check = new DatabaseSync(path);
    expect(readUserVersion(check)).toBe(CURRENT_SCHEMA_VERSION);
    check.close();
    reader.close();
    // The checkpoint waits out the 5 s busy timeout before reporting busy.
  }, 20_000);

  it('refuses a database from a newer build', () => {
    const path = tmp.file('db.sqlite');
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => open(path)).toThrow(/newer than this server/);
  });
});

describe('meta', () => {
  it('starts the world on spring day 1 at 09:00, chosen once at first boot', () => {
    const path = tmp.file('db.sqlite');
    const first = open(path);
    expect(worldSeconds(clock.now(), first.worldEpochMs)).toBe(9 * 3600);
    expect(first.worldEpochMs).toBe(epochForWorldStart(clock.now()));
    expect(clock.now() - first.worldEpochMs).toBe((9 * 3600 * 1000) / TIME_SCALE);
    expect(
      Number.isInteger(first.worldSeed) && first.worldSeed >= 0 && first.worldSeed < 2 ** 32,
    ).toBe(true);
    const { worldEpochMs, worldSeed } = first;
    first.close();

    clock.advance(5 * DAY);
    const again = open(path);
    expect([again.worldEpochMs, again.worldSeed]).toEqual([worldEpochMs, worldSeed]);
    again.close();
  });
});

describe('characters', () => {
  it('creates asleep at the spawn with last_active_at = created_at and ids that are never reused', () => {
    const store = open(tmp.file('db.sqlite'));
    const player = newPlayer(store);
    const a = store.createCharacter({ playerId: player, name: 'Ada', appearance: look(), spawn });
    expect(a).toMatchObject({
      revision: 1,
      state: 0,
      x: 512,
      z: 512,
      heading: 3,
      createdAt: clock.now(),
      lastActiveAt: clock.now(),
    });
    expect(store.deleteAsleepCharacter(player, a.id)).toBe('deleted');
    const b = store.createCharacter({ playerId: player, name: 'Bo', appearance: look(), spawn });
    expect(b.id).toBeGreaterThan(a.id);
    store.close();
  });

  it('saves nothing when the spawn is outside the world or the look has the wrong length', () => {
    const store = open(tmp.file('db.sqlite'));
    const player = newPlayer(store);
    expect(() =>
      store.createCharacter({
        playerId: player,
        name: 'Ada',
        appearance: look(),
        spawn: () => ({ x: 1024, z: 5 }),
      }),
    ).toThrow(RangeError);
    expect(() =>
      store.createCharacter({
        playerId: player,
        name: 'Ada',
        appearance: new Uint8Array(23),
        spawn,
      }),
    ).toThrow(RangeError);
    expect(store.listCharacters(player)).toEqual([]);
    store.close();
  });

  it('bumps the revision once per accepted change, not for a no-op, and leaves last_active_at alone', () => {
    const store = open(tmp.file('db.sqlite'));
    const player = newPlayer(store);
    const c = store.createCharacter({ playerId: player, name: 'Ada', appearance: look(), spawn });
    clock.advance(DAY);
    expect(store.updateCharacter(c.id, { name: 'Bea' })?.revision).toBe(2);
    expect(store.updateCharacter(c.id, { appearance: look(2) })?.revision).toBe(3);
    const both = store.updateCharacter(c.id, { name: 'Cy', appearance: look(3) });
    expect(both?.revision).toBe(4);
    const same = store.updateCharacter(c.id, { name: 'Cy', appearance: look(3) });
    expect(same?.revision).toBe(4);
    expect(same?.lastActiveAt).toBe(c.lastActiveAt);
    expect(store.updateCharacter(999, { name: 'Zed' })).toBeUndefined();
    store.close();
  });

  it('drops a stale thumbnail when the look changes but keeps it for a rename', () => {
    const store = open(tmp.file('db.sqlite'));
    const player = newPlayer(store);
    const c = store.createCharacter({ playerId: player, name: 'Ada', appearance: look(), spawn });
    expect(store.putThumb(c.id, new Uint8Array([1, 2, 3]))).toBe(true);
    store.updateCharacter(c.id, { name: 'Bea' });
    expect(store.getThumb(c.id)).toEqual(new Uint8Array([1, 2, 3]));
    store.updateCharacter(c.id, { appearance: look(2) });
    expect(store.getThumb(c.id)).toBeUndefined();
    expect(store.putThumb(404, new Uint8Array(1))).toBe(false);
    store.close();
  });

  it('deletes only asleep characters of the owner, with their thumbnail', () => {
    const store = open(tmp.file('db.sqlite'));
    const owner = newPlayer(store, 1);
    const other = newPlayer(store, 2);
    const c = store.createCharacter({ playerId: owner, name: 'Ada', appearance: look(), spawn });
    store.putThumb(c.id, new Uint8Array([9]));
    expect(store.deleteAsleepCharacter(other, c.id)).toBe('not_found');
    store.wakeCharacter(owner, c.id);
    expect(store.deleteAsleepCharacter(owner, c.id)).toBe('awake');
    expect(store.getCharacter(c.id)).toBeDefined();
    store.sleepCharacter(c.id, { x: 1, z: 1 });
    expect(store.deleteAsleepCharacter(owner, c.id)).toBe('deleted');
    expect(store.getCharacter(c.id)).toBeUndefined();
    expect(store.getThumb(c.id)).toBeUndefined();
    store.close();
  });
});

describe('sleep, wake and checkpoint', () => {
  it('sets last_active_at on wake and on sleep, and saves the position on sleep', () => {
    const store = open(tmp.file('db.sqlite'));
    const player = newPlayer(store);
    const c = store.createCharacter({ playerId: player, name: 'Ada', appearance: look(), spawn });
    clock.advance(DAY);
    const woken = store.wakeCharacter(player, c.id);
    expect(woken).toMatchObject({ ok: true, character: { state: 1, lastActiveAt: clock.now() } });
    expect(store.wakeCharacter(player, c.id)).toMatchObject({ ok: false, reason: 'awake' });
    clock.advance(1000);
    expect(store.sleepCharacter(c.id, { x: 10.5, z: 20.25, heading: 77 })).toBe(true);
    expect(store.getCharacter(c.id)).toMatchObject({
      state: 0,
      x: 10.5,
      z: 20.25,
      heading: 77,
      lastActiveAt: clock.now(),
    });
    expect(store.sleepCharacter(c.id, { x: 1, z: 1 })).toBe(false);
    store.close();
  });

  it('refuses to wake a foreign, unknown or expired character', () => {
    const ttl = 10_000;
    const store = open(tmp.file('db.sqlite'), ttl);
    const owner = newPlayer(store, 1);
    const other = newPlayer(store, 2);
    const c = store.createCharacter({ playerId: owner, name: 'Ada', appearance: look(), spawn });
    expect(store.wakeCharacter(other, c.id)).toEqual({ ok: false, reason: 'unavailable' });
    expect(store.wakeCharacter(owner, 404)).toEqual({ ok: false, reason: 'unavailable' });
    clock.advance(ttl - 1);
    const wake = store.wakeCharacter(owner, c.id);
    expect(wake.ok).toBe(true);
    store.sleepCharacter(c.id, { x: 1, z: 1 });
    clock.advance(ttl);
    expect(store.wakeCharacter(owner, c.id)).toEqual({ ok: false, reason: 'unavailable' });
    expect(store.getCharacter(c.id)?.state).toBe(0);
    store.close();
  });

  it('checkpoints awake rows in one transaction and never touches asleep or deleted ones', () => {
    const store = open(tmp.file('db.sqlite'));
    const player = newPlayer(store);
    const a = store.createCharacter({ playerId: player, name: 'Ada', appearance: look(), spawn });
    const b = store.createCharacter({ playerId: player, name: 'Bo', appearance: look(), spawn });
    store.wakeCharacter(player, a.id);
    const rows = [
      { id: a.id, x: 1, z: 2, heading: 3, lastActiveAt: clock.now() + 5 },
      { id: b.id, x: 9, z: 9, heading: 9, lastActiveAt: clock.now() + 5 },
      { id: 404, x: 9, z: 9, heading: 9, lastActiveAt: 1 },
    ];
    expect(store.checkpointAwake(rows)).toBe(1);
    expect(store.getCharacter(a.id)).toMatchObject({
      x: 1,
      z: 2,
      heading: 3,
      lastActiveAt: clock.now() + 5,
    });
    expect(store.getCharacter(b.id)).toMatchObject({ x: 512, z: 512, lastActiveAt: clock.now() });
    expect(() =>
      store.checkpointAwake([{ id: a.id, x: -1, z: 0, heading: 0, lastActiveAt: 1 }]),
    ).toThrow(RangeError);
    store.close();
  });

  it('crash recovery puts every awake character to sleep with its saved time, without extending the TTL', () => {
    const path = tmp.file('db.sqlite');
    const first = open(path);
    const player = newPlayer(first);
    const c = first.createCharacter({ playerId: player, name: 'Ada', appearance: look(), spawn });
    first.wakeCharacter(player, c.id);
    first.checkpointAwake([
      { id: c.id, x: 40, z: 50, heading: 9, lastActiveAt: clock.now() + 1000 },
    ]);
    const savedAt = clock.now() + 1000;
    first.close(); // the process "dies" while the character is awake

    clock.advance(3 * DAY);
    const second = open(path);
    expect(second.recoveredAtBoot).toBe(1);
    expect(second.getCharacter(c.id)).toMatchObject({
      state: 0,
      x: 40,
      z: 50,
      heading: 9,
      lastActiveAt: savedAt,
    });
    second.close();

    clock.set(savedAt + INACTIVE_TTL_MS);
    const third = open(path);
    expect(third.recoveredAtBoot).toBe(0);
    expect(third.getCharacter(c.id)?.lastActiveAt).toBe(savedAt);
    expect(third.wakeCharacter(player, c.id)).toEqual({ ok: false, reason: 'unavailable' });
    third.close();
  });
});

describe('wakeAtomic', () => {
  const setup = () => {
    const store = open(tmp.file('db.sqlite'));
    const player = newPlayer(store);
    const make = (name: string) =>
      store.createCharacter({ playerId: player, name, appearance: look(), spawn });
    return { store, player, a: make('A'), b: make('B') };
  };

  it('retires the other character and wakes the target in one commit, at the given position', () => {
    const { store, player, a, b } = setup();
    expect(store.wakeCharacter(player, a.id).ok).toBe(true);
    clock.advance(1000);
    const now = clock.now();
    const result = store.wakeAtomic({
      playerId: player,
      id: b.id,
      now,
      position: { x: 99, z: 297, heading: 9 },
      retire: { id: a.id, x: 10, z: 20, heading: 5, lastActiveAt: now - 500 },
    });
    expect(result.ok).toBe(true);
    expect(store.getCharacter(a.id)).toMatchObject({
      state: 0,
      x: 10,
      z: 20,
      heading: 5,
      lastActiveAt: now - 500,
    });
    expect(store.getCharacter(b.id)).toMatchObject({
      state: 1,
      x: 99,
      z: 297,
      heading: 9,
      lastActiveAt: now,
    });
    expect(store.getPlayer(player)?.lastSeenAt).toBe(now);
    store.close();
  });

  it('an expired target changes nothing, not even the retired character', () => {
    const { store, player, a, b } = setup();
    expect(store.wakeCharacter(player, a.id).ok).toBe(true);
    const now = clock.now() + INACTIVE_TTL_MS;
    const before = JSON.stringify([store.getCharacter(a.id), store.getCharacter(b.id)]);
    expect(
      store.wakeAtomic({
        playerId: player,
        id: b.id,
        now,
        position: { x: 1, z: 1, heading: 0 },
        retire: { id: a.id, x: 10, z: 20, heading: 5, lastActiveAt: now },
      }),
    ).toEqual({ ok: false, reason: 'unavailable' });
    expect(JSON.stringify([store.getCharacter(a.id), store.getCharacter(b.id)])).toBe(before);
    store.close();
  });

  it('refuses a foreign player and times that are not whole u48 milliseconds, writing nothing', () => {
    const { store, player, a, b } = setup();
    const other = newPlayer(store, 2);
    const base = { id: b.id, position: { x: 1, z: 1, heading: 0 } };
    expect(store.wakeAtomic({ ...base, playerId: other, now: clock.now() })).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    for (const now of [Number.NaN, Infinity, -1, 1.5, 2 ** 48]) {
      expect(() => store.wakeAtomic({ ...base, playerId: player, now })).toThrow(RangeError);
    }
    expect(() =>
      store.wakeAtomic({
        ...base,
        playerId: player,
        now: clock.now(),
        retire: { id: a.id, x: 1, z: 1, heading: 0, lastActiveAt: 1.5 },
      }),
    ).toThrow(RangeError);
    expect(store.getCharacter(b.id)?.state).toBe(0);
    for (const at of [Number.NaN, -1, 1.5, 2 ** 48]) {
      expect(() => store.sleepCharacter(a.id, { x: 1, z: 1, lastActiveAt: at })).toThrow(
        RangeError,
      );
      expect(() =>
        store.checkpointAwake([{ id: a.id, x: 1, z: 1, heading: 0, lastActiveAt: at }]),
      ).toThrow(RangeError);
      expect(() => store.touchPlayer(player, at)).toThrow(RangeError);
    }
    store.close();
  });
});

describe('listAsleep', () => {
  it('returns every sleeping character in id order and skips awake ones', () => {
    const store = open(tmp.file('db.sqlite'));
    const one = newPlayer(store, 1);
    const two = newPlayer(store, 2);
    const a = store.createCharacter({ playerId: one, name: 'Ann', appearance: look(), spawn });
    const b = store.createCharacter({ playerId: two, name: 'Bob', appearance: look(), spawn });
    const c = store.createCharacter({ playerId: one, name: 'Cy', appearance: look(), spawn });
    expect(store.listAsleep().map((r) => r.id)).toEqual([a.id, b.id, c.id]);
    store.wakeCharacter(two, b.id);
    expect(store.listAsleep().map((r) => r.id)).toEqual([a.id, c.id]);
    expect(store.listAsleep()[0]).toMatchObject({ name: 'Ann', x: 512, z: 512, heading: 3 });
    store.close();
  });
});
