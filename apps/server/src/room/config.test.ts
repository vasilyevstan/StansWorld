import { describe, expect, it } from 'vitest';
import { TestClock } from '../clock';
import { TokenBucket } from '../rateLimit';
import { resolveRoomConfig } from './config';
import { RoomError } from './errors';

describe('resolveRoomConfig', () => {
  it('uses the plan defaults', () => {
    expect(resolveRoomConfig(604_800_000)).toEqual({
      maxAwake: 32,
      idleSleepMs: 120_000,
      graceMs: 15_000,
      helloTimeoutMs: 5_000,
      checkpointMs: 5_000,
      ttlMs: 604_800_000,
    });
  });

  it('accepts maxAwake from 1 to 255 only', () => {
    expect(resolveRoomConfig(1000, { maxAwake: 1 }).maxAwake).toBe(1);
    expect(resolveRoomConfig(1000, { maxAwake: 255 }).maxAwake).toBe(255);
    for (const bad of [0, 256, 1.5, NaN, Infinity, -1]) {
      expect(() => resolveRoomConfig(1000, { maxAwake: bad })).toThrow(RoomError);
    }
  });

  it('refuses a non-positive or non-finite interval', () => {
    for (const key of ['idleSleepMs', 'graceMs', 'helloTimeoutMs', 'checkpointMs'] as const) {
      for (const bad of [0, -5, NaN, Infinity]) {
        expect(() => resolveRoomConfig(1000, { [key]: bad }), `${key} ${bad}`).toThrow(/positive/);
      }
    }
    expect(() => resolveRoomConfig(0)).toThrow(/ttlMs/);
  });
});

describe('TokenBucket on the monotonic clock', () => {
  it('ignores wall-clock steps and refills with monotonic time', () => {
    const clock = new TestClock();
    const bucket = new TokenBucket({ perSecond: 1, burst: 1 }, clock, 'monotonic');
    expect(bucket.tryTake()).toBe(true);
    clock.set(clock.now() + 3_600_000);
    expect(bucket.tryTake()).toBe(false);
    clock.advance(999);
    expect(bucket.tryTake()).toBe(false);
    clock.advance(1);
    expect(bucket.tryTake()).toBe(true);
  });
});
