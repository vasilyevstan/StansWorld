import { RATE_LIMITS, RENAME_INTERVAL_MS, type RateLimit } from '@stansworld/protocol';
import type { Clock } from './clock';

// A token bucket on the injected clock. It starts full; tokens refill continuously.
export class TokenBucket {
  private tokens: number;
  private last: number;

  // `source` picks the clock reading: wall-clock (the default, shared with the HTTP API) or the
  // monotonic one (per-connection limits, immune to wall-clock steps).
  constructor(
    private readonly limit: RateLimit,
    private readonly clock: Clock,
    private readonly source: 'wall' | 'monotonic' = 'wall',
    start?: number,
  ) {
    this.tokens = limit.burst;
    this.last = this.read(start);
  }

  // A reading no clock may produce is refused before any state changes, so one bad sample cannot
  // poison the bucket: it keeps working once the clock recovers.
  private read(at?: number): number {
    const value = at ?? (this.source === 'wall' ? this.clock.now() : this.clock.monotonic());
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`rate limiter clock reading ${value} is not a finite time >= 0`);
    }
    return value;
  }

  private refill(at?: number): void {
    const now = this.read(at);
    const elapsed = Math.max(0, now - this.last);
    // A backward clock step never moves the baseline back, so time is never credited twice.
    this.last = Math.max(this.last, now);
    this.tokens = Math.min(this.limit.burst, this.tokens + (elapsed * this.limit.perSecond) / 1000);
  }

  // `at` is the caller's own reading of this bucket's clock (the room passes its one sample).
  canTake(count = 1, at?: number): boolean {
    this.refill(at);
    return this.tokens >= count - 1e-9;
  }

  tryTake(count = 1, at?: number): boolean {
    if (!this.canTake(count, at)) return false;
    this.tokens = Math.max(0, this.tokens - count);
    return true;
  }

  retryAfterMs(count = 1): number {
    this.refill();
    const missing = count - this.tokens;
    return missing <= 1e-9 ? 0 : Math.ceil((missing * 1000) / this.limit.perSecond);
  }

  get full(): boolean {
    this.refill();
    return this.tokens >= this.limit.burst;
  }
}

const MAX_IDLE_KEYS = 10_000;

// One bucket per key (a player). Full buckets carry no state, so they are dropped when the map grows.
export class BucketMap {
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(
    private readonly limit: RateLimit,
    private readonly clock: Clock,
    private readonly source: 'wall' | 'monotonic' = 'wall',
  ) {}

  bucket(key: string): TokenBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= MAX_IDLE_KEYS) {
        for (const [k, b] of this.buckets) if (b.full) this.buckets.delete(k);
      }
      bucket = new TokenBucket(this.limit, this.clock, this.source);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }
}

// Character creation: burst 5, refill 1 per minute (a throttle, not a cap; plan 7.3).
export const CREATE_LIMIT: RateLimit = { perSecond: 1 / 60, burst: 5 };
// A rename is allowed once per 10 seconds.
export const RENAME_LIMIT: RateLimit = { perSecond: 1000 / RENAME_INTERVAL_MS, burst: 1 };

// The per-player limits HTTP edits and (from M2a-3) the WebSocket layer share.
export interface Limiters {
  create: BucketMap;
  appearance: BucketMap;
  rename: BucketMap;
}

export function createLimiters(clock: Clock): Limiters {
  return {
    create: new BucketMap(CREATE_LIMIT, clock),
    // Edits are short-window limits: they follow the monotonic clock, so a wall-clock step neither
    // refills nor drains them. Creation is a long throttle and keeps the wall clock.
    appearance: new BucketMap(RATE_LIMITS.appearance, clock, 'monotonic'),
    rename: new BucketMap(RENAME_LIMIT, clock, 'monotonic'),
  };
}
