import { describe, expect, it } from 'vitest';
import { TestClock } from './clock';
import { BucketMap, CREATE_LIMIT, RENAME_LIMIT, TokenBucket, createLimiters } from './rateLimit';

describe('TokenBucket', () => {
  it('allows the burst, refuses the next, and refills with the injected clock', () => {
    const clock = new TestClock();
    const bucket = new TokenBucket(CREATE_LIMIT, clock);
    for (let i = 0; i < 5; i++) expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(false);
    expect(bucket.retryAfterMs()).toBe(60_000);
    clock.advance(59_999);
    expect(bucket.tryTake()).toBe(false);
    clock.advance(1);
    expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(false);
  });

  it('never refills beyond the burst and ignores a clock that goes backwards', () => {
    const clock = new TestClock(1_000_000);
    const bucket = new TokenBucket(RENAME_LIMIT, clock);
    clock.advance(1_000_000);
    expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(false);
    clock.set(0);
    expect(bucket.tryTake()).toBe(false);
  });

  it('canTake does not spend', () => {
    const bucket = new TokenBucket(RENAME_LIMIT, new TestClock());
    expect(bucket.canTake()).toBe(true);
    expect(bucket.canTake()).toBe(true);
    expect(bucket.tryTake()).toBe(true);
    expect(bucket.canTake()).toBe(false);
  });
});

describe('limiters', () => {
  it('follow the protocol: appearance 4/s, rename 1 per 10 s, per player', () => {
    const clock = new TestClock();
    const limiters = createLimiters(clock);
    const a = limiters.appearance.bucket('a');
    expect([1, 2, 3, 4, 5].map(() => a.tryTake())).toEqual([true, true, true, true, false]);
    clock.advance(250);
    expect(a.tryTake()).toBe(true);
    expect(limiters.appearance.bucket('b').tryTake()).toBe(true);
    expect(limiters.appearance.bucket('a')).toBe(a);
    const r = limiters.rename.bucket('a');
    expect(r.tryTake()).toBe(true);
    clock.advance(9_999);
    expect(r.tryTake()).toBe(false);
    clock.advance(1);
    expect(r.tryTake()).toBe(true);
  });

  it('never credits time before the high-water mark after a clock rollback', () => {
    const clock = new TestClock();
    const r = createLimiters(clock).rename.bucket('a');
    clock.set(clock.now() + 20_000);
    expect(r.tryTake()).toBe(true);
    const high = clock.now();
    clock.set(high - 20_000);
    expect(r.tryTake()).toBe(false);
    clock.set(high - 10_000); // 10 s "later" than the rollback point, but before the high-water mark
    expect(r.tryTake()).toBe(false);
    clock.set(high + 9_999);
    expect(r.tryTake()).toBe(false);
    clock.set(high + 10_000);
    expect(r.tryTake()).toBe(true);
  });

  it('BucketMap keeps one bucket per key', () => {
    const map = new BucketMap(CREATE_LIMIT, new TestClock());
    expect(map.bucket('x')).toBe(map.bucket('x'));
    expect(map.bucket('x')).not.toBe(map.bucket('y'));
  });
});
