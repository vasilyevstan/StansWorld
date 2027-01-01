import { describe, expect, it } from 'vitest';
import {
  CELL_RESEND_MS,
  DROP_RADIUS,
  SUBSCRIBE_RADIUS,
  cellCoords,
  cellDistance,
  cellOf,
  cellsAround,
} from './aoi';

describe('cellOf', () => {
  it('maps every one of the 256 cells from its first and last step', () => {
    for (let cz = 0; cz < 16; cz++) {
      for (let cx = 0; cx < 16; cx++) {
        const expected = cx | (cz << 4);
        expect(cellOf(cx * 4096, cz * 4096)).toBe(expected);
        expect(cellOf(cx * 4096 + 4095, cz * 4096 + 4095)).toBe(expected);
        expect(cellCoords(expected)).toEqual({ cx, cz });
      }
    }
  });

  it('puts the world endpoints in the corner cells and 4095 / 4096 on either side of a border', () => {
    expect(cellOf(0, 0)).toBe(0);
    expect(cellOf(65535, 0)).toBe(15);
    expect(cellOf(0, 65535)).toBe(240);
    expect(cellOf(65535, 65535)).toBe(255);
    expect(cellOf(4095, 0)).toBe(0);
    expect(cellOf(4096, 0)).toBe(1);
    expect(cellOf(0, 4095)).toBe(0);
    expect(cellOf(0, 4096)).toBe(16);
  });

  it.each([
    [-1, 0],
    [0, -1],
    [65536, 0],
    [0, 65536],
    [1.5, 0],
    [0, Number.NaN],
    [Number.POSITIVE_INFINITY, 0],
  ])('refuses the position (%s, %s)', (x, z) => {
    expect(() => cellOf(x, z)).toThrow(RangeError);
  });
});

describe('cellsAround', () => {
  it('lists the 5 x 5 block around an interior cell in ascending order', () => {
    const cells = cellsAround(cellOf(8 * 4096, 8 * 4096), SUBSCRIBE_RADIUS);
    expect(cells).toHaveLength(25);
    expect([...cells].sort((a, b) => a - b)).toEqual(cells);
    expect(new Set(cells).size).toBe(25);
    for (const cell of cells) expect(cellDistance(cell, 8 | (8 << 4))).toBeLessThanOrEqual(2);
  });

  it('is clipped at the world edge for every one of the 256 centres', () => {
    for (let cell = 0; cell < 256; cell++) {
      const { cx, cz } = cellCoords(cell);
      const across = (c: number) => Math.min(15, c + 2) - Math.max(0, c - 2) + 1;
      expect(cellsAround(cell, SUBSCRIBE_RADIUS)).toHaveLength(across(cx) * across(cz));
    }
    expect(cellsAround(0, 2)).toHaveLength(9);
    expect(cellsAround(255, 2)).toHaveLength(9);
  });

  it('has a drop radius larger than the subscribe radius (the hysteresis)', () => {
    expect(SUBSCRIBE_RADIUS).toBe(2);
    expect(DROP_RADIUS).toBe(3);
    expect(cellsAround(0x88, DROP_RADIUS)).toHaveLength(49);
    expect(CELL_RESEND_MS).toBe(10_000);
  });

  it.each([-1, 256, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses the bad cell %s',
    (cell) => {
      expect(() => cellsAround(cell, 2)).toThrow(RangeError);
      expect(() => cellCoords(cell)).toThrow(RangeError);
      expect(() => cellDistance(cell, 0)).toThrow(RangeError);
    },
  );

  it('refuses a radius that is not a whole number from 0', () => {
    expect(() => cellsAround(0, -1)).toThrow(RangeError);
    expect(() => cellsAround(0, 1.5)).toThrow(RangeError);
  });
});
