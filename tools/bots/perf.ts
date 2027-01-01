import { loadavg } from 'node:os';
import { performance, PerformanceObserver } from 'node:perf_hooks';
import { p99 } from './gates';

export const WARMUP_TICKS = 100;
export const MEASURED_TICKS = 600;

export interface TickRun {
  samples: number[];
  load: number;
  // Milliseconds of garbage-collection pause inside each measured tick.
  gc: number[];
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
  const gc: number[] = [];
  const observer = new PerformanceObserver(() => undefined);
  observer.observe({ entryTypes: ['gc'] });
  try {
    for (let i = 0; i < warmup + measured; i++) {
      await before();
      observer.takeRecords();
      const start = performance.now();
      work();
      const took = performance.now() - start;
      await after();
      // GC entries are queued shortly after the pause: read them once the loop has yielded.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const pauses = gcInside(observer.takeRecords(), start, start + took);
      if (i >= warmup) {
        samples.push(took);
        gc.push(pauses);
      }
    }
  } finally {
    observer.disconnect();
  }
  return { samples, load, gc };
}

// Milliseconds of GC pause that started inside [from, to] (the timed part of one tick).
export function gcInside(
  entries: readonly { startTime: number; duration: number }[],
  from: number,
  to: number,
): number {
  return entries
    .filter((entry) => entry.startTime >= from && entry.startTime <= to)
    .reduce((sum, entry) => sum + entry.duration, 0);
}

// The n slowest ticks with their index modulo 50 (the 5 s checkpoint falls on a multiple of 50 ticks).
export function slowestTicks(
  samples: readonly number[],
  n = 8,
): { index: number; mod50: number; ms: number }[] {
  return samples
    .map((ms, index) => ({ index, mod50: index % 50, ms }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, n);
}

export function p50(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(0.5 * sorted.length) - 1];
}

// One line for the CI log: where the tick time goes (totals, the advance part, GC inside ticks).
export function describeTicks(
  samples: readonly number[],
  advance: readonly number[],
  gc: readonly number[],
): string {
  const flush = samples.map((total, i) => total - (advance[i] ?? 0));
  const fmt = (values: readonly number[]): string =>
    `p50 ${p50(values).toFixed(3)} p99 ${p99(values).toFixed(3)}`;
  const gcTicks = gc.filter((ms) => ms > 0).length;
  return `tick [${fmt(samples)}] advance [${fmt(advance)}] flush [${fmt(flush)}] gc in ${gcTicks} ticks (${gc.reduce((a, b) => a + b, 0).toFixed(2)} ms)`;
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
