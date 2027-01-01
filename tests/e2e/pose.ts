// Pure helpers of the browser tests (no Playwright import, so a unit test can load them).

export const HEADING_TOLERANCE_STEPS = 0.05;

// The distance between two headings.
export function headingGapSteps(a: number, b: number): number {
  const turn = Math.abs(a - b) % (2 * Math.PI);
  return Math.min(turn, 2 * Math.PI - turn);
}
