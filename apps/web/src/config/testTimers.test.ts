import { describe, expect, it } from 'vitest';
import { DEFAULT_TIMINGS } from '../net';
import { clientTimings, parseTestTimers } from './testTimers';

describe('parseTestTimers', () => {
  it('is undefined when the variable is not set', () => {
    expect(parseTestTimers(undefined)).toBeUndefined();
  });

  it('reads the four timings and leaves the others out', () => {
    expect(
      parseTestTimers('{"activityMs":500,"pingMs":1000,"hiddenSleepMs":3000,"graceMs":8000}'),
    ).toEqual({ activityMs: 500, pingMs: 1000, hiddenSleepMs: 3000, graceMs: 8000 });
    expect(parseTestTimers('{"graceMs":7}')).toEqual({ graceMs: 7 });
    expect(parseTestTimers('{}')).toEqual({});
  });

  it('accepts the real timing itself and nothing above it', () => {
    for (const [key, max] of Object.entries(DEFAULT_TIMINGS)) {
      expect(parseTestTimers(JSON.stringify({ [key]: max }))).toEqual({ [key]: max });
      expect(() => parseTestTimers(JSON.stringify({ [key]: max + 1 }))).toThrow(
        new RegExp(`${key} must be a whole number from 1 to ${max}`),
      );
    }
  });

  it('refuses blank, non-JSON, non-object, unknown, non-integer, zero, negative and unsafe values', () => {
    for (const raw of ['', ' ', 'abc', '[]', 'null', '5', '"x"']) {
      expect(() => parseTestTimers(raw)).toThrow(/must be a JSON object/);
    }
    expect(() => parseTestTimers('{"idleMs":5}')).toThrow(/unknown timing "idleMs"/);
    expect(() => parseTestTimers('{"__proto__":5}')).toThrow(/unknown timing/);
    expect(() => parseTestTimers('{"toString":5}')).toThrow(/unknown timing "toString"/);
    for (const bad of ['"500"', '1.5', '0', '-1', '1e30', 'null', 'true']) {
      expect(() => parseTestTimers(`{"activityMs":${bad}}`)).toThrow(/activityMs must be/);
    }
  });
});

describe('clientTimings', () => {
  it('reads nothing when the variable is not set (the tests run as a development build)', () => {
    expect(import.meta.env.DEV).toBe(true);
    expect(clientTimings()).toBeUndefined();
  });
});
