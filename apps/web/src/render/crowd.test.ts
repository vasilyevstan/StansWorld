import { cellIndex } from '@stansworld/protocol';
import { describe, expect, it } from 'vitest';
import { MAX_MARKERS } from './constants';
import { planCrowd, type CrowdSleeper } from './crowd';

function sleeper(id: number, mx: number, mz: number): CrowdSleeper {
  return { id, mx, mz, x: Math.round(mx * 64), z: Math.round(mz * 64), heading: 0, revision: 1 };
}

const plan = (sleepers: CrowdSleeper[], extra: Partial<Parameters<typeof planCrowd>[0]> = {}) =>
  planCrowd({
    sleepers,
    overflow: new Map(),
    x: 500,
    z: 500,
    drawCount: 40,
    ...extra,
  });

describe('crowd planner', () => {
  it('draws nobody and marks nothing for an empty world', () => {
    expect(plan([])).toEqual({ drawn: [], markers: [] });
  });

  it('draws one sleeper and marks nothing', () => {
    const p = plan([sleeper(1, 510, 510)]);
    expect(p.drawn.map((s) => s.id)).toEqual([1]);
    expect(p.markers).toEqual([]);
  });

  it('draws the 40 nearest of 1,200 and keeps the rest as counts, none lost', () => {
    const sleepers: CrowdSleeper[] = [];
    for (let i = 0; i < 1200; i++)
      sleepers.push(sleeper(i + 1, 20 + (i % 40) * 24, 20 + Math.floor(i / 40) * 30));
    const p = plan(sleepers);
    expect(p.drawn).toHaveLength(40);
    const worstDrawn = Math.max(...p.drawn.map((s) => Math.hypot(s.mx - 500, s.mz - 500)));
    const drawnIds = new Set(p.drawn.map((s) => s.id));
    for (const s of sleepers) {
      if (!drawnIds.has(s.id)) {
        expect(Math.hypot(s.mx - 500, s.mz - 500)).toBeGreaterThanOrEqual(worstDrawn);
      }
    }
    expect(p.markers.length).toBeLessThanOrEqual(MAX_MARKERS);
    // Every marker counts the undrawn sleepers of its cell.
    for (const m of p.markers) {
      const undrawn = sleepers.filter((s) => !drawnIds.has(s.id) && cellIndex(s.x, s.z) === m.cell);
      expect(m.count).toBe(undrawn.length);
    }
  });

  it('keeps every undrawn sleeper in some marker when the cells are few', () => {
    const sleepers: CrowdSleeper[] = [];
    for (let i = 0; i < 100; i++)
      sleepers.push(sleeper(i + 1, 10 + (i % 10) * 5, 10 + Math.floor(i / 10) * 5));
    const p = plan(sleepers, { x: 30, z: 30 });
    expect(p.drawn).toHaveLength(40);
    expect(p.markers.reduce((n, m) => n + m.count, 0)).toBe(60);
  });

  it('adds the server overflow to a cell, and marks a cell of overflow alone at its centre', () => {
    const cell = cellIndex(Math.round(100 * 64), Math.round(100 * 64));
    const p = plan([sleeper(1, 100, 100), sleeper(2, 101, 101)], {
      drawCount: 1,
      overflow: new Map([
        [cell, 7],
        [5, 3],
      ]),
      x: 100,
      z: 100,
    });
    expect(p.markers.find((m) => m.cell === cell)?.count).toBe(8);
    const lone = p.markers.find((m) => m.cell === 5);
    expect(lone).toMatchObject({ count: 3, x: 5 * 64 + 32, z: 32 });
  });

  it('places a marker at the centroid of its undrawn sleepers', () => {
    const p = plan([sleeper(1, 10, 10), sleeper(2, 20, 30), sleeper(3, 30, 20)], {
      drawCount: 1,
      x: 10,
      z: 10,
    });
    expect(p.markers).toHaveLength(1);
    expect(p.markers[0].x).toBeCloseTo(25, 6);
    expect(p.markers[0].z).toBeCloseTo(25, 6);
  });

  it('leaves out the own id, orders markers nearest first, and caps them', () => {
    const sleepers = [sleeper(9, 500, 500)];
    for (let c = 0; c < 30; c++)
      sleepers.push(sleeper(100 + c, (c % 16) * 64 + 5, Math.floor(c / 16) * 64 + 5));
    const p = plan(sleepers, { excludeId: 9, drawCount: 0, x: 0, z: 0 });
    expect(p.drawn).toEqual([]);
    expect(p.markers).toHaveLength(MAX_MARKERS);
    const d = p.markers.map((m) => Math.hypot(m.x, m.z));
    expect([...d].sort((a, b) => a - b)).toEqual(d);
    expect(p.markers.some((m) => m.count === 1 && m.x === 500)).toBe(false);
  });
});
