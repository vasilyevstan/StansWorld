export * from './errors';
export * from './formats';
export * from './sample';
export * from './nav';
export * from './movement';
export * from './spawn';
export * from './hash';
export * from './fixture';

// The world runs 60x faster than real time: one world day is 24 real minutes.
export const TIME_SCALE = 60;
export const SECONDS_PER_DAY = 86_400;
export const DAYS_PER_SEASON = 120;
export const DAYS_PER_YEAR = 480;

// World seconds since the world's epoch, derived from the wall clock so no time is ever sent.
export function worldSeconds(nowMs: number, epochMs: number): number {
  return ((nowMs - epochMs) * TIME_SCALE) / 1000;
}
