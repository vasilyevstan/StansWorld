import { describe, expect, it } from 'vitest';
import { BucketMap, CREATE_LIMIT, RENAME_LIMIT, TokenBucket, createLimiters } from './rateLimit';

describe('TokenBucket', () => {
  it('allows the burst, refuses the next, and refills with the time it is given', () => {
    const bucket = new TokenBucket(CREATE_LIMIT, 0);
    for (let i = 0; i < 5; i++) expect(bucket.tryTake(1, 0)).toBe(true);
    expect(bucket.tryTake(1, 0)).toBe(false);
    expect(bucket.retryAfterMs(1, 0)).toBe(60_000);
    expect(bucket.tryTake(1, 59_999)).toBe(false);
    expect(bucket.tryTake(1, 60_000)).toBe(true);
    expect(bucket.tryTake(1, 60_000)).toBe(false);
  });

  it('never refills beyond the burst and ignores time that goes backwards', () => {
    const bucket = new TokenBucket(RENAME_LIMIT, 1_000_000);
    expect(bucket.tryTake(1, 2_000_000)).toBe(true);
    expect(bucket.tryTake(1, 2_000_000)).toBe(false);
    expect(bucket.tryTake(1, 0)).toBe(false);
  });

  it('canTake does not spend', () => {
    const bucket = new TokenBucket(RENAME_LIMIT, 0);
    expect(bucket.canTake(1, 0)).toBe(true);
    expect(bucket.canTake(1, 0)).toBe(true);
    expect(bucket.tryTake(1, 0)).toBe(true);
    expect(bucket.canTake(1, 0)).toBe(false);
  });

  it('never credits time before the high-water mark after a rollback', () => {
    const r = new BucketMap(RENAME_LIMIT).bucket('a', 0);
    expect(r.tryTake(1, 20_000)).toBe(true);
    expect(r.tryTake(1, 0)).toBe(false);
    expect(r.tryTake(1, 10_000)).toBe(false);
    expect(r.tryTake(1, 29_999)).toBe(false);
    expect(r.tryTake(1, 30_000)).toBe(true);
  });

  it('a bad time is refused without changing the bucket', () => {
    const bucket = new TokenBucket(RENAME_LIMIT, 0);
    for (const bad of [Number.NaN, -1, Infinity]) {
      expect(() => bucket.tryTake(1, bad)).toThrow(RangeError);
    }
    expect(() => new TokenBucket(RENAME_LIMIT, Number.NaN)).toThrow(RangeError);
    expect(bucket.tryTake(1, 0)).toBe(true);
    expect(bucket.tryTake(1, 0)).toBe(false);
  });
});

describe('limiters', () => {
  it('follow the protocol: appearance 4/s, rename 1 per 10 s, per player', () => {
    const limiters = createLimiters();
    const a = limiters.appearance.bucket('a', 0);
    expect([1, 2, 3, 4, 5].map(() => a.tryTake(1, 0))).toEqual([true, true, true, true, false]);
    expect(a.tryTake(1, 250)).toBe(true);
    expect(limiters.appearance.bucket('b', 250).tryTake(1, 250)).toBe(true);
    expect(limiters.appearance.bucket('a', 250)).toBe(a);
    const r = limiters.rename.bucket('a', 0);
    expect(r.tryTake(1, 0)).toBe(true);
    expect(r.tryTake(1, 9_999)).toBe(false);
    expect(r.tryTake(1, 10_000)).toBe(true);
  });

  it('BucketMap keeps a separate bucket for inherited property names', () => {
    const map = new BucketMap(RENAME_LIMIT);
    for (const key of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
      expect(() => map.bucket(key, 0)).not.toThrow();
      expect(map.bucket(key, 0).tryTake(1, 0)).toBe(true);
      expect(map.bucket(key, 0).tryTake(1, 0)).toBe(false);
    }
    expect(map.bucket('other', 0).tryTake(1, 0)).toBe(true);
  });

  it('BucketMap keeps one bucket per key', () => {
    const map = new BucketMap(CREATE_LIMIT);
    expect(map.bucket('x', 0)).toBe(map.bucket('x', 0));
    expect(map.bucket('x', 0)).not.toBe(map.bucket('y', 0));
  });
});
