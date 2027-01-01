import { RATE_LIMITS, RENAME_INTERVAL_MS, type RateLimit } from '@stansworld/protocol';

// A token bucket on a time the caller supplies (it reads no clock). It starts full at `start`;
// tokens refill continuously. Which clock feeds it (wall or monotonic) is the caller's choice.
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly limit: RateLimit,
    start: number,
  ) {
    this.tokens = limit.burst;
    this.last = check(start);
  }

  private refill(at: number): void {
    const now = check(at);
    const elapsed = Math.max(0, now - this.last);
    // A backward step never moves the baseline back, so time is never credited twice.
    this.last = Math.max(this.last, now);
    this.tokens = Math.min(this.limit.burst, this.tokens + (elapsed * this.limit.perSecond) / 1000);
  }

  canTake(count: number, at: number): boolean {
    this.refill(at);
    return this.tokens >= count - 1e-9;
  }

  tryTake(count: number, at: number): boolean {
    if (!this.canTake(count, at)) return false;
    this.tokens = Math.max(0, this.tokens - count);
    return true;
  }

  retryAfterMs(count: number, at: number): number {
    this.refill(at);
    const missing = count - this.tokens;
    return missing <= 1e-9 ? 0 : Math.ceil((missing * 1000) / this.limit.perSecond);
  }

  full(at: number): boolean {
    this.refill(at);
    return this.tokens >= this.limit.burst;
  }
}

// A reading no clock may produce is refused before any state changes, so one bad sample cannot
// poison a bucket: it keeps working once the caller's clock recovers.
function check(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`rate limiter time ${value} is not a finite time >= 0`);
  }
  return value;
}

const MAX_IDLE_KEYS = 10_000;

// One bucket per key (a player). Full buckets carry no state, so they are dropped when the map grows.
export class BucketMap {
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(private readonly limit: RateLimit) {}

  bucket(key: string, at: number): TokenBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= MAX_IDLE_KEYS) {
        for (const [k, b] of this.buckets) if (b.full(at)) this.buckets.delete(k);
      }
      bucket = new TokenBucket(this.limit, at);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }
}

// Character creation: burst 5, refill 1 per minute (a throttle, not a cap; plan 7.3).
export const CREATE_LIMIT: RateLimit = { perSecond: 1 / 60, burst: 5 };
// A rename is allowed once per 10 seconds.
export const RENAME_LIMIT: RateLimit = { perSecond: 1000 / RENAME_INTERVAL_MS, burst: 1 };

// The per-player limits HTTP edits and the WebSocket layer share. Callers pass their one sample of
// the right clock: `create` takes wall time; `appearance` and `rename` take monotonic time, so a
// wall-clock step neither refills nor drains them.
export interface Limiters {
  create: BucketMap;
  appearance: BucketMap;
  rename: BucketMap;
}

export function createLimiters(): Limiters {
  return {
    create: new BucketMap(CREATE_LIMIT),
    appearance: new BucketMap(RATE_LIMITS.appearance),
    rename: new BucketMap(RENAME_LIMIT),
  };
}
