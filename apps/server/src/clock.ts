// The only injected seam: wall-clock milliseconds. Tests control time through TestClock.
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export class TestClock implements Clock {
  private ms: number;

  constructor(startMs = Date.UTC(2030, 0, 1)) {
    this.ms = startMs;
  }

  now(): number {
    return this.ms;
  }

  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError(`cannot advance by ${ms} ms`);
    this.ms += ms;
  }

  set(ms: number): void {
    this.ms = ms;
  }
}
