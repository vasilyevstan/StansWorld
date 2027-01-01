import { AOI_CELLS_PER_SIDE, AOI_CELL_COUNT, MAX_STEP, cellIndex } from '@stansworld/protocol';

// Pure AOI geometry on the 16 x 16 grid of 64 m cells (plan section 6). No state, no clock.

// A client is sent the 5 x 5 block around its cell, and a cell is dropped only once it lies more
// than 3 cells away (7 x 7): standing on a border never makes cells flap.
export const SUBSCRIBE_RADIUS = 2;
export const DROP_RADIUS = 3;

// A cell a client already has is re-sent at most this often after a change.
export const CELL_RESEND_MS = 10_000;

function checkCell(cell: number): void {
  if (!Number.isInteger(cell) || cell < 0 || cell >= AOI_CELL_COUNT) {
    throw new RangeError(`cell must be an integer from 0 to ${AOI_CELL_COUNT - 1}`);
  }
}

// The cell of a quantised position; both coordinates must be u16 steps.
export function cellOf(x: number, z: number): number {
  for (const v of [x, z]) {
    if (!Number.isInteger(v) || v < 0 || v > MAX_STEP) {
      throw new RangeError('x and z must be u16 steps');
    }
  }
  return cellIndex(x, z);
}

export function cellCoords(cell: number): { cx: number; cz: number } {
  checkCell(cell);
  return { cx: cell % AOI_CELLS_PER_SIDE, cz: Math.floor(cell / AOI_CELLS_PER_SIDE) };
}

// Chebyshev distance in cells.
export function cellDistance(a: number, b: number): number {
  const p = cellCoords(a);
  const q = cellCoords(b);
  return Math.max(Math.abs(p.cx - q.cx), Math.abs(p.cz - q.cz));
}

// Every cell within `radius` of `cell` that lies inside the world, ascending.
export function cellsAround(cell: number, radius: number): number[] {
  if (!Number.isInteger(radius) || radius < 0)
    throw new RangeError('radius must be a whole number');
  const { cx, cz } = cellCoords(cell);
  const cells: number[] = [];
  for (let z = Math.max(0, cz - radius); z <= Math.min(AOI_CELLS_PER_SIDE - 1, cz + radius); z++) {
    for (
      let x = Math.max(0, cx - radius);
      x <= Math.min(AOI_CELLS_PER_SIDE - 1, cx + radius);
      x++
    ) {
      cells.push(x + z * AOI_CELLS_PER_SIDE);
    }
  }
  return cells;
}
