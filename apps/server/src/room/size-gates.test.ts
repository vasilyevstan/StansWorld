import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { quantise, wireBytes, type ServerMessage } from '@stansworld/protocol';
import { cellOf } from './aoi';
import { frame, makeFixture, moveTo, type Fixture, type RecordingSink } from './kit';

// Plan section 6, calculated budgets for the join and for crossing a cell border. The measurement
// is the bytes of every server frame that reached the client, WebSocket header included
// (`wireBytes`), counted with the real codec, the real room and a real SQLite file, with the worst
// id widths: 4-byte ids and revisions, 32-byte names. A gate is two-sided: within 15 % of the
// calculated figure and at or below the budget, and it counts the records, so a client that never
// joins fails it.

let fx: Fixture;
beforeEach(() => {
  fx = makeFixture();
});
afterEach(() => fx.close());

const FIRST_4_BYTE_ID = 2 ** 21;
const NAME = (n: number): string => `Character-${String(n).padStart(4, '0')}`.padEnd(32, 'x');

interface Band {
  calculated: number;
  budget: number;
}

// The failures of one measurement against a band (empty when the gate passes).
function bandFailures(measured: number, band: Band): string[] {
  const failures: string[] = [];
  if (measured > band.budget) failures.push(`${measured} B is over the budget ${band.budget} B`);
  if (measured > band.calculated * 1.15) failures.push(`${measured} B is over calculated + 15 %`);
  if (measured < band.calculated * 0.85) failures.push(`${measured} B is under calculated - 15 %`);
  return failures;
}

const JOIN_300: Band = { calculated: 9592, budget: 10_000 };
const JOIN_1200: Band = { calculated: 21_292, budget: 22_000 };
const CROSSINGS: Band = { calculated: 3175, budget: 3175 };

// The exact totals this fixture measures (sum of wireBytes over every server frame); the band
// gates above them allow for the codec to change, these pin that the framing and the widths are
// really counted (a meter without headers or a 3-byte id changes them by dozens of bytes).
const MEASURED = { join300: 9223, join1200: 20_923, crossings: 3144 };

// The size of a list of server frames on the wire: payload plus the WebSocket header (2 bytes, 4
// from 126 bytes up).
const wireOf = (frames: readonly number[]): number =>
  frames.reduce((sum, length) => sum + wireBytes('server', length), 0);
const wire = (sink: RecordingSink): number => wireOf(sink.frames);
const count = (sink: RecordingSink, type: ServerMessage['type']): number =>
  sink.all.filter((m) => m.type === type).length;

// The joiner stands in column 8, row 8, so it subscribes to columns 6 to 10 of rows 6 to 10.
const WINDOW = Array.from({ length: 25 }, (_, i) => (6 + Math.floor(i / 5)) * 16 + 6 + (i % 5));
const cellIds = (sink: RecordingSink): number[] =>
  sink.all.flatMap((m) => (m.type === 'CELL' ? [m.cell] : [])).sort((a, b) => a - b);

// Ids from 2^21 up, so every varint is 4 bytes wide.
function seedIdsAtWorstWidth(): void {
  fx.character(200, 'Seed');
  const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
  try {
    db.exec(`DELETE FROM characters`);
    db.exec(`UPDATE sqlite_sequence SET seq = ${FIRST_4_BYTE_ID - 1} WHERE name = 'characters'`);
  } finally {
    db.close();
  }
}

function widenRevisions(): void {
  const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
  try {
    db.exec(`UPDATE characters SET revision = ${FIRST_4_BYTE_ID} + (id % 1000)`);
  } finally {
    db.close();
  }
}

const CENTRE = 8 * 64 + 32;

// `perCell` sleepers in each of the cells cx, cz in [cxFrom, cxTo] x [6, 10], owned by players
// 100 to 199; returns their ids.
function seedSleepers(perCell: number, cxFrom = 6, cxTo = 10): number[] {
  const ids: number[] = [];
  for (let cx = cxFrom; cx <= cxTo; cx++) {
    for (let cz = 6; cz <= 10; cz++) {
      for (let i = 0; i < perCell; i++) {
        const c = fx.character(
          100 + (ids.length % 100),
          NAME(ids.length),
          cx * 64 + 1 + (i % 8) * 7,
          cz * 64 + 1 + Math.floor(i / 8) * 9,
        );
        ids.push(c.id);
      }
    }
  }
  return ids;
}

interface Joined {
  sink: RecordingSink;
  sleeperIds: number[];
  awakeIds: number[];
}

// 31 awake players around the joiner, `perCell` sleepers in the 25 cells, then the 32nd player
// joins and asks for 71 profiles (31 players and 40 sleepers) in two requests.
function join(perCell: number, options: { profiles?: 'none' | 'once' | 'twice' } = {}): Joined {
  seedIdsAtWorstWidth();
  const sleeperIds = seedSleepers(perCell);
  const awake = Array.from({ length: 31 }, (_, i) =>
    fx.character(1 + i, NAME(5000 + i), CENTRE + (i % 6) - 3, CENTRE + Math.floor(i / 6) - 2),
  );
  const me = fx.character(32, NAME(9999), CENTRE, CENTRE);
  widenRevisions();
  fx.reopen();
  for (let i = 0; i < awake.length; i++) fx.join(1 + i, awake[i].id);
  const { session, sink } = fx.join(32, me.id);
  const awakeIds = sink.all.filter((m) => m.type === 'ENTER').map((m) => (m as { id: number }).id);
  const listed = sink.all.flatMap((m) => (m.type === 'CELL' ? m.sleepers.map((s) => s.id) : []));
  const wanted = [...awakeIds, ...listed.slice(0, 40)];
  const mode = options.profiles ?? 'once';
  if (mode !== 'none') {
    for (let round = 0; round < (mode === 'twice' ? 2 : 1); round++) {
      session.receive(frame({ type: 'PROFILE_REQ', ids: wanted.slice(0, 48) }));
      session.receive(frame({ type: 'PROFILE_REQ', ids: wanted.slice(48) }));
    }
  }
  return { sink, sleeperIds, awakeIds };
}

function expectWorstWidths(sink: RecordingSink): void {
  for (const m of sink.all) {
    if (m.type === 'CELL') {
      for (const s of m.sleepers) {
        expect(s.id).toBeGreaterThanOrEqual(FIRST_4_BYTE_ID);
        expect(s.revision).toBeGreaterThanOrEqual(FIRST_4_BYTE_ID);
      }
    }
    if (m.type === 'ENTER') {
      expect(m.id).toBeGreaterThanOrEqual(FIRST_4_BYTE_ID);
      expect(m.revision).toBeGreaterThanOrEqual(FIRST_4_BYTE_ID);
    }
    if (m.type === 'PROFILE') {
      expect(m.id).toBeGreaterThanOrEqual(FIRST_4_BYTE_ID);
      expect(m.revision).toBeGreaterThanOrEqual(FIRST_4_BYTE_ID);
      expect(Buffer.byteLength(m.name)).toBe(32);
    }
  }
}

describe('the gate itself is two-sided', () => {
  it.each([
    ['over the budget', 10_001],
    ['over calculated + 15 %', 11_100],
    ['under calculated - 15 %', 8_100],
    ['a client that never joins', 0],
  ])('fails %s', (_name, measured) => {
    expect(bandFailures(measured, JOIN_300)).not.toEqual([]);
  });

  it('passes a figure inside the band', () => {
    expect(bandFailures(9_223, JOIN_300)).toEqual([]);
  });

  // The budgets of the plan's table, to the byte: a ceiling raised above them must fail here.
  it.each([
    ['300 sleepers', 10_000, JOIN_300],
    ['1,200 sleepers', 22_000, JOIN_1200],
    ['20 crossings', 3175, CROSSINGS],
  ])('the budget of %s is %i B: that passes, one byte more fails', (_name, budget, band) => {
    expect(bandFailures(budget, band)).toEqual([]);
    expect(bandFailures(budget + 1, band)).toEqual([expect.stringContaining('over the budget')]);
  });

  // On the real bands the budget is always tighter than calculated + 15 %, so each bound is pinned
  // on a band where it is the one that binds.
  it('each bound fires on its own, at the byte: calculated + 15 %, calculated - 15 %, the budget', () => {
    const band: Band = { calculated: 1000, budget: 5000 };
    expect(bandFailures(1150, band)).toEqual([]);
    expect(bandFailures(1151, band)).toEqual([expect.stringContaining('over calculated + 15 %')]);
    expect(bandFailures(850, band)).toEqual([]);
    expect(bandFailures(849, band)).toEqual([expect.stringContaining('under calculated - 15 %')]);
    expect(bandFailures(5000, { calculated: 5000, budget: 5000 })).toEqual([]);
    expect(bandFailures(5001, { calculated: 5000, budget: 5000 })).toEqual([
      expect.stringContaining('over the budget'),
    ]);
  });
});

describe('the meter counts the WebSocket header of every frame', () => {
  it.each([
    [[1], 3],
    [[125], 127],
    [[126], 130],
    [[65_535], 65_539],
    [[1, 125, 126, 65_535], 3 + 127 + 130 + 65_539],
    [[], 0],
  ])('frames %j measure %i B', (frames, expected) => {
    expect(wireOf(frames)).toBe(expected);
  });

  it('a recording sink is measured from its frame sizes, not from its payload sum', () => {
    const sink = { frames: [10, 200] } as RecordingSink;
    expect(wire(sink)).toBe(210 + 2 + 4);
  });
});

describe('join: 300 sleepers in range, 31 players, 71 profiles', () => {
  it('stays within 15 % of 9,592 B and at most 10 KB, record counts included', () => {
    const { sink } = join(12);
    expectWorstWidths(sink);
    expect(count(sink, 'WELCOME')).toBe(1);
    expect(count(sink, 'CELL')).toBe(25);
    expect(cellIds(sink)).toEqual(WINDOW);
    expect(sink.all.flatMap((m) => (m.type === 'CELL' ? m.sleepers : []))).toHaveLength(300);
    expect(count(sink, 'ENTER')).toBe(31);
    expect(count(sink, 'PROFILE')).toBe(71);
    expect(bandFailures(wire(sink), JOIN_300)).toEqual([]);
    expect(wire(sink)).toBe(MEASURED.join300);
  });

  it('control: the same join without a single PROFILE_REQ fails the gate (71 profiles missing)', () => {
    const { sink } = join(12, { profiles: 'none' });
    expect(count(sink, 'PROFILE')).toBe(0);
    expect(bandFailures(wire(sink), JOIN_300)).not.toEqual([]);
  });

  it('control: asking for every profile twice fails the gate from above', () => {
    const { sink } = join(12, { profiles: 'twice' });
    expect(bandFailures(wire(sink), JOIN_300).join()).toContain('over the budget');
  });

  it('control: a join with half the sleepers fails the gate from below', () => {
    const { sink } = join(6);
    expect(bandFailures(wire(sink), JOIN_300).join()).toContain('under');
  });
});

describe('join with the K cap in all 25 cells: 49 sleepers per cell, 48 listed and 1 overflow', () => {
  it('stays within 15 % of 21,292 B and at most 22 KB', () => {
    const { sink } = join(49);
    expectWorstWidths(sink);
    expect(count(sink, 'CELL')).toBe(25);
    expect(cellIds(sink)).toEqual(WINDOW);
    const cells = sink.all.filter((m) => m.type === 'CELL') as Extract<
      ServerMessage,
      { type: 'CELL' }
    >[];
    expect(cells.every((c) => c.sleepers.length === 48 && c.overflow === 1)).toBe(true);
    expect(count(sink, 'PROFILE')).toBe(71);
    expect(bandFailures(wire(sink), JOIN_1200)).toEqual([]);
    expect(wire(sink)).toBe(MEASURED.join1200);
  });

  it('control: asking for every profile twice fails the gate from above', () => {
    const { sink } = join(49, { profiles: 'twice' });
    expect(bandFailures(wire(sink), JOIN_1200).join()).toContain('over the budget');
  });

  it('control: the 300-sleeper join is far under this band', () => {
    const { sink } = join(12);
    expect(bandFailures(wire(sink), JOIN_1200).join()).toContain('under');
  });
});

interface Step {
  column: number;
  row: number;
  accepted: boolean;
  frames: number;
  types: string[];
}

describe('20 alternating crossings of one interior cell border', () => {
  // The client stands at x = 575.9 m (cell column 8) and steps over the border at 576 m and back.
  function cross(perCell: number): { sink: RecordingSink; steps: Step[] } {
    seedIdsAtWorstWidth();
    seedSleepers(perCell, 6, 11);
    const me = fx.character(32, NAME(9999), 575.9, CENTRE);
    widenRevisions();
    fx.reopen();
    const { session, sink } = fx.join(32, me.id);
    const mover = fx.room.awakeById.get(me.id)!;
    sink.clear();
    const steps: Step[] = [];
    for (let i = 0; i < 20; i++) {
      const target = i % 2 === 0 ? 576.1 : 575.9;
      const framesBefore = sink.frames.length;
      const messagesBefore = sink.all.length;
      fx.clock.advance(200);
      fx.room.advance(fx.clock.monotonic());
      session.receive(moveTo(target, CENTRE, 0, 1));
      const { x, z } = mover.validator.authority;
      const cell = cellOf(x, z);
      steps.push({
        column: cell & 15,
        row: cell >> 4,
        accepted: x === quantise(target) && z === quantise(CENTRE),
        frames: sink.frames.length - framesBefore,
        types: sink.all.slice(messagesBefore).map((m) => m.type),
      });
    }
    return { sink, steps };
  }

  it('costs the 5 new CELLs once: at most 3,175 B and nothing repeated after warm-up', () => {
    const { sink, steps } = cross(48);
    expect(steps).toHaveLength(20);
    expect(steps.every((s) => s.accepted)).toBe(true);
    expect(steps.map((s) => s.column)).toEqual(Array.from({ length: 20 }, (_, i) => 9 - (i % 2)));
    expect(steps.every((s) => s.row === 8)).toBe(true);
    expect(steps[0].frames).toBe(1);
    expect(steps[0].types).toEqual(Array(5).fill('CELL'));
    expect(steps.slice(1).map((s) => [s.frames, s.types])).toEqual(
      Array.from({ length: 19 }, () => [0, []]),
    );
    expect(count(sink, 'CORRECT')).toBe(0);
    expect(count(sink, 'REJECT')).toBe(0);
    const cells = sink.all.filter((m) => m.type === 'CELL') as Extract<
      ServerMessage,
      { type: 'CELL' }
    >[];
    // Column 11 of rows 6 to 10: the five cells that came into the 5 x 5 window.
    expect(cells.map((c) => c.cell).sort((a, b) => a - b)).toEqual(
      [6, 7, 8, 9, 10].map((row) => row * 16 + 11),
    );
    for (const c of cells) {
      expect(c.sleepers).toHaveLength(48);
      expect(c.overflow).toBe(0);
    }
    expectWorstWidths(sink);
    expect(bandFailures(wire(sink), CROSSINGS)).toEqual([]);
    expect(wire(sink)).toBe(MEASURED.crossings);
  });

  it('control: crossing into empty cells fails the gate from below', () => {
    const { sink } = cross(0);
    expect(bandFailures(wire(sink), CROSSINGS).join()).toContain('under');
  });

  it('control: resending the 5 CELLs at every crossing would fail the gate from above', () => {
    const { sink } = cross(48);
    expect(bandFailures(wire(sink) * 20, CROSSINGS).join()).toContain('over the budget');
  });
});
