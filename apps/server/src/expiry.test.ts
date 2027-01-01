import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TestClock } from './clock';
import {
  INACTIVE_TTL_MS,
  PURGE_INTERVAL_MS,
  isExpired,
  purgeExpired,
  startPurgeJob,
  type Scheduler,
} from './expiry';
import { openStore, type Store } from './store';
import { makeTempDir, type TempDir } from './testing';

const HOUR = 3_600_000;
const look = () => new Uint8Array(24);
const spawn = () => ({ x: 100, z: 100 });

describe('isExpired', () => {
  it('keeps a character at TTL - 1 ms and deletes it at exactly the TTL', () => {
    const last = 1_000_000;
    expect(isExpired(last + INACTIVE_TTL_MS - 1, last, INACTIVE_TTL_MS)).toBe(false);
    expect(isExpired(last + INACTIVE_TTL_MS, last, INACTIVE_TTL_MS)).toBe(true);
    expect(isExpired(last + INACTIVE_TTL_MS + 1, last, INACTIVE_TTL_MS)).toBe(true);
  });

  it('defaults to seven days', () => {
    expect(INACTIVE_TTL_MS).toBe(7 * 24 * HOUR);
  });
});

describe('purge', () => {
  let tmp: TempDir;
  let clock: TestClock;
  let store: Store;
  let player: Uint8Array;

  beforeEach(() => {
    tmp = makeTempDir();
    clock = new TestClock();
    store = openStore(tmp.file('db.sqlite'), { clock, ttlMs: INACTIVE_TTL_MS, log: () => {} });
    player = new Uint8Array(32).fill(1);
    store.createPlayer(player);
  });
  afterEach(() => {
    store.close();
    tmp.remove();
  });

  const make = (name: string) =>
    store.createCharacter({ playerId: player, name, appearance: look(), spawn });
  const purge = () => purgeExpired(store, clock.now(), INACTIVE_TTL_MS, () => {});

  it('removes only expired asleep characters, at the exact boundary, and returns their ids', () => {
    const old = make('Old');
    clock.advance(1);
    const young = make('Young');
    clock.set(old.lastActiveAt + INACTIVE_TTL_MS - 1);
    expect(purge()).toEqual([]);
    clock.advance(1);
    expect(purge()).toEqual([old.id]);
    expect(store.getCharacter(old.id)).toBeUndefined();
    expect(store.getCharacter(young.id)).toBeDefined();
  });

  it('never removes an awake character, however old its last_active_at is', () => {
    const c = make('Awake');
    store.wakeCharacter(player, c.id);
    clock.advance(30 * 24 * HOUR);
    expect(purge()).toEqual([]);
    expect(store.getCharacter(c.id)?.state).toBe(1);
  });

  it('keeps a character woken one hour ago, even one that was nearly expired when woken', () => {
    const c = make('Woken');
    clock.advance(INACTIVE_TTL_MS - 1);
    expect(store.wakeCharacter(player, c.id).ok).toBe(true);
    clock.advance(HOUR);
    expect(purge()).toEqual([]);
    store.sleepCharacter(c.id, { x: 5, z: 5 });
    expect(purge()).toEqual([]);
    expect(store.getCharacter(c.id)).toBeDefined();
  });

  it('logs the count and reports removals through the boot run and the hourly schedule', () => {
    const c = make('Old');
    const logs: string[] = [];
    const removed: number[][] = [];
    let tick: () => void = () => {};
    const scheduler: Scheduler = {
      every(ms, task) {
        expect(ms).toBe(PURGE_INTERVAL_MS);
        tick = task;
        return { stop() {} };
      },
    };
    clock.advance(INACTIVE_TTL_MS);
    const job = startPurgeJob({
      target: store,
      clock,
      ttlMs: INACTIVE_TTL_MS,
      scheduler,
      log: (m) => logs.push(m),
      onRemoved: (ids) => removed.push(ids),
    });
    expect(removed).toEqual([[c.id]]);
    expect(logs).toEqual(['purge: removed 1 expired character(s)']);
    const d = make('Next');
    clock.advance(INACTIVE_TTL_MS);
    tick();
    expect(removed).toEqual([[c.id], [d.id]]);
    expect(logs).toHaveLength(2);
    job.stop();
  });
});
