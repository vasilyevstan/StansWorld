import { availableParallelism, loadavg } from 'node:os';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import {
  describeTicks,
  gcInside,
  MEASURED_TICKS,
  measureTicks,
  p50,
  p99,
  quietMachine,
  slowestTicks,
  tickTimeFailures,
  TICK_P99_MS,
  WARMUP_TICKS,
} from '../../tools/bots';
import { RemoteSim, downstreamShortfalls } from './bot-remote';

// Plan section 6: the server's tick (advance plus flush) costs at most 5 ms at p99 with 100 bots,
// 600 measured ticks after 100 warm-up ticks of the real tick work. It is a timing test, so it
// runs only on a quiet machine (one-minute load average below 4) and records the load. One
// timing-only rerun is allowed when the first run misses; both results are recorded. The definition:
// join, 100 warm-up ticks, 600 measured ticks (no settle steps: the join transient is over within
// 6 ticks of the WELCOME, measured locally).

// The server runs in its own process (bot-remote-child.ts) and times its own tick; the bots run
// here, so bot CPU and bot garbage are never inside the measured tick.
let sim: RemoteSim | undefined;
afterEach(async () => {
  await sim?.stop();
  sim = undefined;
});

async function measureSwarm(): Promise<{
  samples: number[];
  load: number;
  advance: number[];
  gc: number[];
  starved: string[];
}> {
  sim = await RemoteSim.start(100);
  await sim.connectAll();
  await sim.joinAll();
  const load = loadavg()[0];
  const samples: number[] = [];
  const advance: number[] = [];
  const gc: number[] = [];
  let before: number[] = [];
  for (let i = 0; i < WARMUP_TICKS + MEASURED_TICKS; i++) {
    if (i === WARMUP_TICKS) before = sim.bots.map((b) => b.connWireDown);
    const timing = await sim.step();
    if (i >= WARMUP_TICKS) {
      samples.push(timing.whole);
      advance.push(timing.advance);
      gc.push(timing.gc);
    }
  }
  const starved = downstreamShortfalls(
    before,
    sim.bots.map((b) => b.connWireDown),
    MEASURED_TICKS,
  );
  await sim.stop();
  sim = undefined;
  return { samples, load, advance, gc, starved };
}

describe('tick time gate', () => {
  it('p99 of 600 ticks with 100 bots is at most 5 ms', async () => {
    const load = await quietMachine(4, 240_000);
    if (load >= 4) {
      throw new Error(`the machine is busy (load ${load}); rerun the tick gate when it is quiet`);
    }
    const results: string[] = [];
    let failures: string[] = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      const { samples, load: at, advance, gc, starved } = await measureSwarm();
      failures = [...tickTimeFailures(samples, MEASURED_TICKS), ...starved];
      results.push(
        `run ${attempt}: p99 ${p99(samples).toFixed(3)} ms, load ${at.toFixed(2)}, ${describeTicks(samples, advance, gc)}`,
      );
      if (process.env.TICKGATE_JSON) {
        const flush = samples.map((total, i) => total - (advance[i] ?? 0));
        console.log(
          `TICKGATE ${JSON.stringify({
            attempt,
            load: at,
            cpus: availableParallelism(),
            whole: { p50: p50(samples), p99: p99(samples) },
            advance: { p50: p50(advance), p99: p99(advance) },
            flush: { p50: p50(flush), p99: p99(flush) },
            passed: failures.length === 0,
            slowest: slowestTicks(samples),
          })}`,
        );
      }
      if (failures.length === 0) break;
    }
    console.log(
      `tick p99 (${WARMUP_TICKS} warm-up, ${MEASURED_TICKS} measured): ${results.join(' | ')}`,
    );
    expect(failures).toEqual([]);
  }, 600_000);

  it('NEGATIVE: a 6 ms tick fails the gate', async () => {
    const spin = (ms: number): void => {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        /* busy */
      }
    };
    const { samples } = await measureTicks(
      async () => undefined,
      () => spin(6),
      async () => undefined,
      2,
      50,
    );
    expect(samples).toHaveLength(50);
    expect(p99(samples)).toBeGreaterThan(TICK_P99_MS);
    expect(tickTimeFailures(samples, 50)).toEqual([expect.stringContaining('over 5 ms')]);
  });

  it('counts exactly 600 ticks and takes the value at rank ceil(0.99 n)', () => {
    expect(tickTimeFailures(Array(599).fill(1))).toEqual(['599 ticks measured, not 600']);
    const seven = [...Array(593).fill(1), ...Array(7).fill(9)];
    expect(p99(seven)).toBe(9);
    expect(tickTimeFailures(seven)).toEqual([expect.stringContaining('over 5 ms')]);
    expect(tickTimeFailures([...Array(594).fill(1), ...Array(6).fill(9)])).toEqual([]);
    expect(p99([1, 2, 3])).toBe(3);
  });

  it('the breakdown line splits a tick into advance and flush and counts GC ticks', () => {
    const total = [2, 4, 6, 8];
    const advance = [1, 3, 4, 5];
    expect(p50(total)).toBe(4);
    expect(describeTicks(total, advance, [0, 0.5, 0, 1.5])).toBe(
      'tick [p50 4.000 p99 8.000] advance [p50 3.000 p99 5.000] flush [p50 1.000 p99 3.000] gc in 2 ticks (2.00 ms)',
    );
  });

  it('counts only the GC pauses that start inside the timed part of the tick', () => {
    const entries = [
      { startTime: 9.9, duration: 1 },
      { startTime: 10, duration: 2 },
      { startTime: 12, duration: 4 },
      { startTime: 12.1, duration: 8 },
    ];
    expect(gcInside(entries, 10, 12)).toBe(6);
    expect(gcInside(entries, 20, 30)).toBe(0);
  });

  it('lists the slowest ticks with their index modulo 50', () => {
    const samples = Array.from({ length: 120 }, (_, i) => (i === 99 ? 9 : i === 101 ? 7 : 1));
    expect(slowestTicks(samples, 2)).toEqual([
      { index: 99, mod50: 49, ms: 9 },
      { index: 101, mod50: 1, ms: 7 },
    ]);
  });

  it('records the GC pause that falls inside a tick', async () => {
    const churn = (): void => {
      let keep: unknown[] = [];
      for (let i = 0; i < 400; i++) keep = [new Array(50_000).fill(i), keep.length];
    };
    const { gc } = await measureTicks(
      async () => undefined,
      churn,
      async () => undefined,
      0,
      5,
    );
    expect(gc).toHaveLength(5);
    expect(gc.some((ms) => ms > 0)).toBe(true);
  });
});
