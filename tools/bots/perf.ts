import { loadavg } from 'node:os';
import { performance } from 'node:perf_hooks';

export const WARMUP_TICKS = 100;
export const MEASURED_TICKS = 600;

export interface TickRun {
  samples: number[];
  load: number;
}

// Times only `work` (the server's tick: advance plus flush). `before` (clock, bot frames in) and
// `after` (bot frames out) run outside the timer. Warm-up ticks are run and discarded.
export async function measureTicks(
  before: () => Promise<void>,
  work: () => void,
  after: () => Promise<void>,
  warmup = WARMUP_TICKS,
  measured = MEASURED_TICKS,
): Promise<TickRun> {
  const load = loadavg()[0];
  const samples: number[] = [];
  for (let i = 0; i < warmup + measured; i++) {
    await before();
    const start = performance.now();
    work();
    const took = performance.now() - start;
    await after();
    if (i >= warmup) samples.push(took);
  }
  return { samples, load };
}

// Waits (polling) until the one-minute load average is below `max`, for at most `timeoutMs`.
// Returns the last load reading either way, so the caller records it.
export async function quietMachine(max = 4, timeoutMs = 120_000): Promise<number> {
  const limit = Date.now() + timeoutMs;
  let load = loadavg()[0];
  while (load >= max && Date.now() < limit) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    load = loadavg()[0];
  }
  return load;
}
