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
  private forcedWall: number | undefined;
  private forcedMono: number | undefined;
  private step = 0;

  constructor(startMs = Date.UTC(2030, 0, 1)) {
    this.wall = startMs;
  }

  now(): number {
    if (this.forcedWall !== undefined) return this.forcedWall;
    const value = this.wall;
    this.wall += this.step;
    return value;
  }

  monotonic(): number {
    return this.forcedMono ?? this.mono;
  }

  // Test controls: make a clock return a value no clock may return (until `undefined`), or make
  // every wall reading move on by `ms` (a clock that changes between two reads of one operation).
  forceWall(value: number | undefined): void {
    this.forcedWall = value;
  }

  forceMonotonic(value: number | undefined): void {
    this.forcedMono = value;
  }

  autoStepWall(ms: number): void {
    this.step = ms;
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
