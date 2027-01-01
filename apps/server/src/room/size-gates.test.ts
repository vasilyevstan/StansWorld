import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { wireBytes, type ServerMessage } from '@stansworld/protocol';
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

const wire = (sink: RecordingSink): number =>
  sink.frames.reduce((sum, length) => sum + wireBytes('server', length), 0);
const count = (sink: RecordingSink, type: ServerMessage['type']): number =>
  sink.all.filter((m) => m.type === type).length;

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
    expect(bandFailures(9_298, JOIN_300)).toEqual([]);
  });
});

describe('join: 300 sleepers in range, 31 players, 71 profiles', () => {
  it('stays within 15 % of 9,592 B and at most 10 KB, record counts included', () => {
    const { sink } = join(12);
    expectWorstWidths(sink);
    expect(count(sink, 'WELCOME')).toBe(1);
    expect(count(sink, 'CELL')).toBe(25);
    expect(sink.all.flatMap((m) => (m.type === 'CELL' ? m.sleepers : []))).toHaveLength(300);
    expect(count(sink, 'ENTER')).toBe(31);
    expect(count(sink, 'PROFILE')).toBe(71);
    expect(bandFailures(wire(sink), JOIN_300)).toEqual([]);
  });

  it('control: the same join without a single PROFILE_REQ fails the gate (71 profiles missing)', () => {
    const { sink } = join(12, { profiles: 'none' });
    expect(count(sink, 'PROFILE')).toBe(0);
    expect(bandFailures(wire(sink), JOIN_300)).not.toEqual([]);
  });

  it('control: asking for every profile twice fails the gate from above', () => {
    const { sink } = join(12, { profiles: 'twice' });
    expect(bandFailures(wire(sink), JOIN_300).join()).toContain('over');
  });

  it('control: a join with half the sleepers fails the gate from below', () => {
    const { sink } = join(6);
    expect(bandFailures(wire(sink), JOIN_300).join()).toContain('under');
  });
});

describe('join with the K cap in all 25 cells: 1,200 sleepers, the same 71 profiles', () => {
  it('stays within 15 % of 21,292 B and at most 22 KB', () => {
    const { sink } = join(48);
    expectWorstWidths(sink);
    expect(count(sink, 'CELL')).toBe(25);
    const cells = sink.all.filter((m) => m.type === 'CELL') as Extract<
      ServerMessage,
      { type: 'CELL' }
    >[];
    expect(cells.every((c) => c.sleepers.length === 48 && c.overflow === 0)).toBe(true);
    expect(count(sink, 'PROFILE')).toBe(71);
    expect(bandFailures(wire(sink), JOIN_1200)).toEqual([]);
  });

  it('control: the 300-sleeper join is far under this band', () => {
    const { sink } = join(12);
    expect(bandFailures(wire(sink), JOIN_1200).join()).toContain('under');
  });
});

describe('20 alternating crossings of one interior cell border', () => {
  // The client stands at x = 575.9 m (cell column 8) and steps over the border at 576 m and back.
  function cross(perCell: number): RecordingSink {
    seedIdsAtWorstWidth();
    seedSleepers(perCell, 6, 11);
    const me = fx.character(32, NAME(9999), 575.9, CENTRE);
    widenRevisions();
    fx.reopen();
    const { session, sink } = fx.join(32, me.id);
    sink.clear();
    for (let i = 0; i < 20; i++) {
      fx.clock.advance(200);
      fx.room.advance(fx.clock.monotonic());
      session.receive(moveTo(i % 2 === 0 ? 576.1 : 575.9, CENTRE, 0, 1));
    }
    return sink;
  }

  it('costs the 5 new CELLs once: at most 3,175 B and nothing repeated after warm-up', () => {
    const sink = cross(48);
    expect(sink.all.map((m) => m.type)).toEqual(Array(5).fill('CELL'));
    expect(sink.frames).toHaveLength(1);
    expect(bandFailures(wire(sink), CROSSINGS)).toEqual([]);
  });

  it('control: crossing into empty cells fails the gate from below', () => {
    const sink = cross(0);
    expect(bandFailures(wire(sink), CROSSINGS).join()).toContain('under');
  });

  it('control: resending the 5 CELLs at every crossing would fail the gate from above', () => {
    expect(bandFailures(3159 * 20, CROSSINGS).join()).toContain('over');
  });
});
