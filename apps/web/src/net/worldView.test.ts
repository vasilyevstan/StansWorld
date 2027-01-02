import { describe, expect, it } from 'vitest';
import { Motion, quantise, type ServerMessage, type Sleeper } from '@stansworld/protocol';
import { WorldView } from './worldView';

const q = quantise;
const sleeper = (id: number, mx: number, mz: number, revision = 1): Sleeper => ({
  id,
  x: q(mx),
  z: q(mz),
  heading: 0,
  revision,
});
const cell = (index: number, sleepers: Sleeper[], overflow = 0): ServerMessage => ({
  type: 'CELL',
  cell: index,
  overflow,
  sleepers,
});
const enter = (slot: number, id: number, mx = 10, mz = 10, revision = 1): ServerMessage => ({
  type: 'ENTER',
  slot,
  id,
  x: q(mx),
  z: q(mz),
  heading: 0,
  state: Motion.idle,
  revision,
});
const update = (tick: number, slot: number, mx: number, mz = 10): ServerMessage => ({
  type: 'UPDATE',
  tick,
  movers: [{ slot, x: q(mx), z: q(mz), heading: 0, state: Motion.run }],
});

// Cell (0, 0) is metres 0 to 64; cell index 1 is x 64 to 128.
const NOW = 10_050;

describe('WorldView cells', () => {
  it('replaces a cell wholesale, and drops it on CELL_DROP', () => {
    const view = new WorldView();
    view.apply(cell(0, [sleeper(1, 5, 5), sleeper(2, 6, 6)]), NOW);
    view.apply(cell(0, [sleeper(2, 6, 6), sleeper(3, 7, 7)], 4), NOW);
    expect(view.sleepers().map((s) => s.id)).toEqual([2, 3]);
    expect(view.overflowSleeping).toBe(4);
    view.apply({ type: 'CELL_DROP', cell: 0 }, NOW);
    expect(view.cells.size).toBe(0);
    expect(view.sleepers()).toEqual([]);
  });

  it('lists a sleeper once when two cells know it, preferring the newer cell', () => {
    const view = new WorldView();
    view.apply(cell(0, [sleeper(1, 5, 5)]), NOW);
    view.apply(cell(1, [sleeper(1, 70, 5)]), NOW);
    expect(view.sleepers()).toHaveLength(1);
    expect(view.sleepers()[0].mx).toBe(70);
    view.apply(cell(0, [sleeper(1, 6, 6)]), NOW);
    expect(view.sleepers()[0].mx).toBe(6);
  });

  it('forgets a sleeper on FORGET, wherever it is listed', () => {
    const view = new WorldView();
    view.apply(cell(0, [sleeper(1, 5, 5), sleeper(2, 6, 6)]), NOW);
    view.apply(cell(1, [sleeper(1, 70, 5)]), NOW);
    view.apply({ type: 'FORGET', id: 1, reason: 0 }, NOW);
    expect(view.sleepers().map((s) => s.id)).toEqual([2]);
  });

  it('picks the nearest sleepers, nearest first, ties by id, at most 40 by default', () => {
    const view = new WorldView();
    const many = Array.from({ length: 60 }, (_, i) => sleeper(i + 1, 1 + i, 1));
    view.apply(cell(0, many.slice(0, 48)), NOW);
    view.apply(cell(1, many.slice(48)), NOW);
    const near = view.nearestSleepers(0, 1);
    expect(near).toHaveLength(40);
    expect(near.map((s) => s.id)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(view.nearestSleepers(0, 1, 3).map((s) => s.id)).toEqual([1, 2, 3]);
    const tie = new WorldView();
    tie.apply(cell(0, [sleeper(9, 3, 1), sleeper(4, 1, 3)]), NOW);
    expect(tie.nearestSleepers(1, 1, 2).map((s) => s.id)).toEqual([4, 9]);
  });
});

describe('WorldView awake players', () => {
  it('adds on ENTER, removes on LEAVE, and ignores an UPDATE for an unknown slot', () => {
    const view = new WorldView();
    view.apply(enter(3, 30), NOW);
    expect(view.players.get(3)).toMatchObject({ id: 30, revision: 1 });
    view.apply(update(100, 9, 20), NOW);
    expect(view.players.size).toBe(1);
    view.apply({ type: 'LEAVE', slot: 3, reason: 0 }, NOW);
    expect(view.players.size).toBe(0);
  });

  it('stamps an UPDATE with its unwrapped server tick', () => {
    const view = new WorldView();
    view.apply(enter(1, 10), NOW);
    view.apply(update(100, 1, 12), NOW);
    view.apply(update(101, 1, 12.5), NOW);
    view.apply(update(99, 1, 99), NOW);
    expect(view.players.get(1)?.snapshots.map((s) => s.t)).toEqual([10_000, 10_100]);
    expect(view.players.get(1)?.snapshots[1].x).toBe(12.5);
  });

  it('moves a woken sleeper out of its cell on ENTER, and a slot change drops the old slot', () => {
    const view = new WorldView();
    view.apply(cell(0, [sleeper(7, 5, 5)]), NOW);
    view.apply(enter(2, 7), NOW);
    expect(view.sleepers()).toEqual([]);
    view.apply(enter(5, 7), NOW);
    expect([...view.players.keys()]).toEqual([5]);
  });

  it('turns an awake player into a sleeper of its cell on SLEEP, when the cell is known', () => {
    const view = new WorldView();
    view.apply(cell(0, []), NOW);
    view.apply(enter(1, 10, 20, 20, 4), NOW);
    view.apply({ type: 'SLEEP', slot: 1, x: q(21), z: q(22), heading: 9 }, NOW);
    expect(view.players.size).toBe(0);
    expect(view.sleepers()).toMatchObject([{ id: 10, mx: 21, mz: 22, heading: 9, revision: 4 }]);

    view.apply(enter(2, 11, 200, 200), NOW);
    view.apply({ type: 'SLEEP', slot: 2, x: q(200), z: q(200), heading: 0 }, NOW);
    expect(view.players.size).toBe(0);
    expect(view.sleepers().map((s) => s.id)).toEqual([10]);
    view.apply({ type: 'SLEEP', slot: 2, x: q(1), z: q(1), heading: 0 }, NOW);
    expect(view.sleepers().map((s) => s.id)).toEqual([10]);
  });

  it('ranks awake players in range before sleepers when it asks for profiles', () => {
    const view = new WorldView();
    view.apply(cell(0, [sleeper(1, 3, 3, 2), sleeper(2, 4, 4, 1)]), NOW);
    view.apply(enter(1, 50, 40, 40, 6), NOW);
    view.apply(enter(2, 51, 30, 30, 5), NOW);
    view.apply(enter(3, 52, 900, 900, 5), NOW);
    expect(view.wantedProfiles(0, 0, 192)).toEqual([
      { id: 51, revision: 5 },
      { id: 50, revision: 6 },
      { id: 1, revision: 2 },
      { id: 2, revision: 1 },
    ]);
  });
});

describe('WorldView.clear (WELCOME)', () => {
  it('empties cells and players and keeps the profile cache', () => {
    const view = new WorldView();
    view.apply(cell(0, [sleeper(1, 5, 5)]), NOW);
    view.apply(enter(1, 10), NOW);
    view.apply(
      { type: 'PROFILE', id: 1, revision: 3, name: 'Ann', appearance: new Uint8Array(24) },
      NOW,
    );
    view.clear();
    expect(view.cells.size).toBe(0);
    expect(view.players.size).toBe(0);
    expect(view.profiles.has(1, 3)).toBe(true);
  });
});

describe('WorldView.apply PROFILE', () => {
  it('caches by id and revision, and raises the revision of an awake player', () => {
    const view = new WorldView();
    view.apply(enter(1, 10, 10, 10, 1), NOW);
    view.apply(
      { type: 'PROFILE', id: 10, revision: 2, name: 'Bo', appearance: new Uint8Array(24) },
      NOW,
    );
    expect(view.profiles.get(10)?.name).toBe('Bo');
    expect(view.players.get(1)?.revision).toBe(2);
    view.apply(
      { type: 'PROFILE', id: 10, revision: 1, name: 'Old', appearance: new Uint8Array(24) },
      NOW,
    );
    expect(view.profiles.get(10)?.name).toBe('Bo');
  });
});

describe('WorldView ENTER snapshot is provisional', () => {
  it('the first UPDATE of the slot replaces it, whatever its stamp', () => {
    const view = new WorldView();
    // ENTER is stamped with the arrival time (tick 102); the UPDATE that follows carries tick 101
    view.apply(enter(1, 10, 10, 10), 10_250);
    view.apply(update(101, 1, 20), 10_260);
    const track = view.players.get(1)?.snapshots ?? [];
    expect(track.map((s) => [s.t, s.x])).toEqual([[10_100, 20]]);
  });

  it('later snapshots are ordered as before: a newer one is added, an older one dropped', () => {
    const view = new WorldView();
    view.apply(enter(1, 10, 10, 10), 10_250);
    view.apply(update(101, 1, 20), 10_260);
    view.apply(update(102, 1, 21), 10_260);
    view.apply(update(101, 1, 99), 10_270);
    const track = view.players.get(1)?.snapshots ?? [];
    expect(track.map((s) => [s.t, s.x])).toEqual([
      [10_100, 20],
      [10_200, 21],
    ]);
  });

  it('an UPDATE that mentions another slot leaves this ENTER snapshot in place', () => {
    const view = new WorldView();
    view.apply(enter(1, 10, 10, 10), 10_250);
    view.apply(enter(2, 11, 30, 10), 10_250);
    view.apply(update(102, 2, 31), 10_260);
    expect(view.players.get(1)?.snapshots.map((s) => s.x)).toEqual([10]);
  });
});

describe('WorldView SLEEP orders the cell it writes', () => {
  // Defensive: a consistent server never lists an awake id in a cell, but a record written by SLEEP
  // must win over any older record of the same id.
  it('the position of a SLEEP wins over an older record of the same sleeper in another cell', () => {
    const view = new WorldView();
    view.apply(cell(0, []), NOW);
    view.apply(enter(3, 1, 5, 5), NOW);
    view.apply(cell(1, [sleeper(1, 70, 5)]), NOW);
    view.apply({ type: 'SLEEP', slot: 3, x: q(6), z: q(6), heading: 0 }, NOW);
    expect(view.sleepers()).toHaveLength(1);
    expect(view.sleepers()[0].mx).toBe(6);
  });
});

describe('WorldView ties', () => {
  it('orders equally near sleepers by id, whatever order the cells list them in', () => {
    const view = new WorldView();
    // four sleepers on the corners of a square round (50, 50), all 5 m away
    view.apply(
      cell(0, [sleeper(9, 55, 50), sleeper(3, 45, 50), sleeper(7, 50, 55), sleeper(5, 50, 45)]),
      NOW,
    );
    expect(view.nearestSleepers(50, 50).map((s) => s.id)).toEqual([3, 5, 7, 9]);
    expect(view.nearestSleepers(50, 50, 2).map((s) => s.id)).toEqual([3, 5]);
  });

  it('orders equally near awake players by slot, and only within range', () => {
    const view = new WorldView();
    view.apply(enter(4, 40, 55, 50), NOW);
    view.apply(enter(2, 20, 45, 50), NOW);
    view.apply(enter(3, 30, 50, 55), NOW);
    view.apply(enter(1, 10, 50, 140), NOW);
    expect(view.awakeInRange(50, 50, 6).map((p) => p.slot)).toEqual([2, 3, 4]);
    expect(view.awakeInRange(50, 50, 5).map((p) => p.slot)).toEqual([2, 3, 4]);
    expect(view.awakeInRange(50, 50, 4.9)).toEqual([]);
    expect(view.awakeInRange(50, 50, 100).map((p) => p.slot)).toEqual([2, 3, 4, 1]);
  });

  it('measures an awake player at the last snapshot, not the first of its track', () => {
    const view = new WorldView();
    view.apply(enter(1, 10, 10, 10), 10_000);
    view.apply(update(101, 1, 10), 10_050);
    view.apply(update(102, 1, 100), 10_150);
    expect(view.players.get(1)?.snapshots).toHaveLength(2);
    expect(view.awakeInRange(100, 10, 1).map((p) => p.id)).toEqual([10]);
    expect(view.awakeInRange(10, 10, 1)).toEqual([]);
  });

  it('measures an awake player at the last snapshot, not the drawn pose', () => {
    const view = new WorldView();
    view.apply(enter(1, 10, 10, 10), 10_000);
    view.apply(update(101, 1, 100), 10_050);
    expect(view.awakeInRange(100, 10, 1).map((p) => p.id)).toEqual([10]);
    expect(view.awakeInRange(10, 10, 1)).toEqual([]);
  });
});

describe('WorldView.drawRemotes', () => {
  it('draws each player at the render time and snaps a far one', () => {
    const view = new WorldView();
    view.apply(enter(1, 10, 10, 10), 10_000);
    view.apply(update(101, 1, 10.5), 10_050);
    view.apply(update(102, 1, 11), 10_150);
    const first = view.drawRemotes(10_100, 16);
    // the ENTER snapshot is provisional: the first UPDATE (tick 101) is the start of the track
    expect(first[0]).toMatchObject({ slot: 1, id: 10, snapped: true, mode: 'before' });
    expect(first[0].pose.x).toBeCloseTo(10.5, 9);
    view.apply(update(103, 1, 20), 10_250);
    const far = view.drawRemotes(10_300, 16);
    expect(far[0].snapped).toBe(true);
    expect(far[0].pose.x).toBeCloseTo(20, 9);
  });
});
