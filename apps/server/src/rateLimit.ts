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
  ) {
    this.tokens = limit.burst;
    this.last = this.read();
  }

  private read(): number {
    return this.source === 'wall' ? this.clock.now() : this.clock.monotonic();
  }

  private refill(): void {
    const now = this.read();
    const elapsed = Math.max(0, now - this.last);
    // A backward clock step never moves the baseline back, so time is never credited twice.
    this.last = Math.max(this.last, now);
    this.tokens = Math.min(this.limit.burst, this.tokens + (elapsed * this.limit.perSecond) / 1000);
  }

  canTake(count = 1): boolean {
    this.refill();
    return this.tokens >= count - 1e-9;
  }

  tryTake(count = 1): boolean {
    if (!this.canTake(count)) return false;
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
  ) {}

  bucket(key: string): TokenBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= MAX_IDLE_KEYS) {
        for (const [k, b] of this.buckets) if (b.full) this.buckets.delete(k);
      }
      bucket = new TokenBucket(this.limit, this.clock);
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
    appearance: new BucketMap(RATE_LIMITS.appearance, clock),
    rename: new BucketMap(RENAME_LIMIT, clock),
  };
}
