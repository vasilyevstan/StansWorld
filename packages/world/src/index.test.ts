import { describe, expect, it } from 'vitest';
import { DAYS_PER_SEASON, DAYS_PER_YEAR, SECONDS_PER_DAY, worldSeconds } from './index';

const MINUTE_MS = 60_000;
const REAL_DAY_MS = 24 * 60 * MINUTE_MS;
const epoch = 1_800_000_000_000;

describe('worldSeconds', () => {
  it('runs 60 times faster than real time', () => {
    expect(worldSeconds(epoch + 1000, epoch)).toBe(61);
  });

  it('makes one world day 24 real minutes and one world year 8 real days', () => {
    expect(worldSeconds(epoch + 24 * MINUTE_MS, epoch)).toBe(SECONDS_PER_DAY);
    expect(worldSeconds(epoch + 8 * REAL_DAY_MS, epoch) / SECONDS_PER_DAY).toBe(DAYS_PER_YEAR);
    expect(DAYS_PER_YEAR).toBe(4 * DAYS_PER_SEASON);
  });
});
