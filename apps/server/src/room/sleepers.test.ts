import { describe, expect, it } from 'vitest';
import { CELL_SLEEPER_CAP } from '@stansworld/protocol';
import { SleeperIndex, type SleeperEntry } from './sleepers';

const entry = (id: number, cell: number, owner = 'p0', lastActiveAt = 0): SleeperEntry => ({
  id,
  playerKey: owner,
  x: (cell & 15) * 4096 + 10,
  z: (cell >> 4) * 4096 + 10,
  heading: id % 256,
  revision: 1,
  lastActiveAt,
});

const all = () => true;

describe('SleeperIndex', () => {
  it('keeps one sleeper in each of the 256 cells apart', () => {
    const index = new SleeperIndex();
    for (let cell = 0; cell < 256; cell++) index.add(entry(cell + 1, cell));
    expect(index.size).toBe(256);
    for (let cell = 0; cell < 256; cell++) {
      const listed = index.list(cell, 'nobody', all);
      expect(listed.sleepers.map((s) => s.id)).toEqual([cell + 1]);
      expect(listed.overflow).toBe(0);
    }
  });

  it('lists the owner first, then by id, capped at K with the overflow counted', () => {
    const index = new SleeperIndex();
    for (let id = 1; id <= 60; id++) index.add(entry(id, 5));
    for (const id of [100, 101, 102]) index.add(entry(id, 5, 'me'));
    const listed = index.list(5, 'me', all);
    expect(listed.sleepers).toHaveLength(CELL_SLEEPER_CAP);
    expect(listed.sleepers.slice(0, 3).map((s) => s.id)).toEqual([100, 101, 102]);
    expect(listed.sleepers.slice(3).map((s) => s.id)).toEqual(
      Array.from({ length: 45 }, (_, i) => i + 1),
    );
    expect(listed.overflow).toBe(63 - CELL_SLEEPER_CAP);
    // Control: a stranger gets the plain id order.
    const other = index.list(5, 'you', all);
    expect(other.sleepers.slice(0, 3).map((s) => s.id)).toEqual([1, 2, 3]);
    expect(other.overflow).toBe(63 - CELL_SLEEPER_CAP);
  });

  it('orders the non-owner sleepers by id whatever order they were added in', () => {
    const index = new SleeperIndex();
    index.add(entry(5, 7));
    index.add(entry(3, 7));
    index.add(entry(4, 7, 'me'));
    expect(index.list(7, 'me', all).sleepers.map((s) => s.id)).toEqual([4, 3, 5]);
  });

  it('counts only visible sleepers, so the cap and the overflow ignore the hidden ones', () => {
    const index = new SleeperIndex();
    for (let id = 1; id <= 50; id++) index.add(entry(id, 7, 'p0', id <= 5 ? 1 : 0));
    const listed = index.list(7, 'x', (e) => e.lastActiveAt === 0);
    expect(listed.sleepers).toHaveLength(CELL_SLEEPER_CAP - 3);
    expect(listed.overflow).toBe(0);
  });

  it('moves an entry between cells on add, removes by id and reports what was removed', () => {
    const index = new SleeperIndex();
    index.add(entry(1, 3));
    index.add({ ...entry(1, 4), revision: 2 });
    expect(index.size).toBe(1);
    expect(index.list(3, 'x', all).sleepers).toEqual([]);
    expect(index.list(4, 'x', all).sleepers.map((s) => s.revision)).toEqual([2]);
    expect(index.remove(1)?.revision).toBe(2);
    expect(index.remove(1)).toBeUndefined();
    expect(index.size).toBe(0);
  });

  it('exposes the cell an entry lives in', () => {
    const index = new SleeperIndex();
    index.add(entry(9, 0x21));
    expect(index.get(9)?.cell).toBe(0x21);
    expect(index.get(10)).toBeUndefined();
  });
});
