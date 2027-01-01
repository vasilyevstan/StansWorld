import { describe, expect, it } from 'vitest';
import {
  AOI_CELL_COUNT,
  AOI_CELLS_PER_SIDE,
  MAX_STEP,
  WORLD_SIZE_M,
  cellIndex,
  dequantise,
  quantise,
} from './index';

describe('cellIndex', () => {
  it('maps every 64 m cell to its own byte, row by row', () => {
    const seen = new Set<number>();
    for (let cz = 0; cz < AOI_CELLS_PER_SIDE; cz++) {
      for (let cx = 0; cx < AOI_CELLS_PER_SIDE; cx++) {
        const first = cellIndex(cx * 4096, cz * 4096);
        const last = cellIndex(cx * 4096 + 4095, cz * 4096 + 4095);
        expect(first).toBe(cz * AOI_CELLS_PER_SIDE + cx);
        expect(last).toBe(first);
        seen.add(first);
      }
    }
    expect(seen.size).toBe(AOI_CELL_COUNT);
  });

  it('puts the world endpoints in the first and last cell', () => {
    expect(cellIndex(0, 0)).toBe(0);
    expect(cellIndex(MAX_STEP, MAX_STEP)).toBe(AOI_CELL_COUNT - 1);
  });
});

describe('quantise', () => {
  it('keeps the interior error within half a step (0.78 cm)', () => {
    const last = dequantise(MAX_STEP);
    let worst = 0;
    for (let metres = 0; metres <= last; metres += 0.0137) {
      worst = Math.max(worst, Math.abs(dequantise(quantise(metres)) - metres));
    }
    expect(worst).toBeLessThanOrEqual(0.0078125 + 1e-9);
    expect(quantise(last)).toBe(MAX_STEP);
  });

  it('clamps at the world edges and rejects NaN', () => {
    expect(quantise(-5)).toBe(0);
    expect(quantise(WORLD_SIZE_M)).toBe(MAX_STEP);
    expect(quantise(5000)).toBe(MAX_STEP);
    expect(() => quantise(Number.NaN)).toThrow(RangeError);
  });
});
