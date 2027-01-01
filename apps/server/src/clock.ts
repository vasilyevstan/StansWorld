// The injected time source. `now()` is wall-clock milliseconds (last_active_at and the TTL);
// `monotonic()` is a never-decreasing millisecond reading for timers, rate limits and movement
// validation, so a wall-clock step never fires or delays them. Tests control both through TestClock.
export interface Clock {
  now(): number;
  monotonic(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
};

export class TestClock implements Clock {
  private wall: number;
  private mono = 0;

  constructor(startMs = Date.UTC(2030, 0, 1)) {
    this.wall = startMs;
  }

  now(): number {
    return this.wall;
  }

  monotonic(): number {
    return this.mono;
  }

  // Real time passing: both clocks move forward together.
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`cannot advance by ${ms} ms`);
    this.wall += ms;
    this.mono += ms;
  }

  // A wall-clock step (NTP, a manual change, a suspended laptop): the monotonic clock is unaffected.
  set(ms: number): void {
    this.wall = ms;
  }
}
