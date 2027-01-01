export const PROTOCOL_VERSION = 1;

export const WORLD_SIZE_M = 1024;

// x and z travel as u16: 65,536 steps over 1,024 m is 1/64 m (1.5625 cm) per step.
export const STEPS_PER_M = 64;
export const MAX_STEP = 0xffff;

// Interest management: a 16 x 16 grid of 64 m cells, so a cell id fits in one byte.
export const AOI_CELLS_PER_SIDE = 16;
export const AOI_CELL_COUNT = AOI_CELLS_PER_SIDE * AOI_CELLS_PER_SIDE;

// Metres to a u16 step, clamped to the world. Interior error is at most half a step (0.78 cm).
export function quantise(metres: number): number {
  if (Number.isNaN(metres)) throw new RangeError('metres must be a number');
  return Math.min(MAX_STEP, Math.max(0, Math.round(metres * STEPS_PER_M)));
}

export function dequantise(step: number): number {
  return step / STEPS_PER_M;
}

// AOI cell of a quantised position (u16 x and z): (x >> 12) | ((z >> 12) << 4).
export function cellIndex(x: number, z: number): number {
  return (x >> 12) | ((z >> 12) << 4);
}

export * from './constants';
export * from './codec';
export * from './wire';
