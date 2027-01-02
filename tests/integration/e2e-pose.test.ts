import { describe, expect, it } from 'vitest';
import { HEADING_TOLERANCE_STEPS, headingGapSteps } from '../e2e/pose';

// A heading is a wire byte: 0..255, a full turn is 256 steps.
describe('headingGapSteps', () => {
  const rows: [number, number, number][] = [
    [0, 0, 0],
    [64, 64, 0],
    [255, 0, 1],
    [0, 255, 1],
    [0, 128, 128],
    [10, 54, 44],
    [200, 20, 76],
    [1, 2, 1],
    [192, 64, 128],
  ];

  it.each(rows)('(%i, %i) is %i steps', (a, b, gap) => {
    expect(headingGapSteps(a, b)).toBe(gap);
  });

  it('is symmetric', () => {
    for (const [a, b] of rows) expect(headingGapSteps(b, a)).toBe(headingGapSteps(a, b));
  });

  it('a gap of 44 steps is far outside the tolerance', () => {
    expect(headingGapSteps(10, 54)).toBeGreaterThan(HEADING_TOLERANCE_STEPS);
  });
});
