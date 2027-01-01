import { afterEach, describe, expect, it } from 'vitest';
import { p50, tickTimeFailures } from '../../tools/bots';
import { RemoteSim } from './bot-remote';

// The negative control of the out-of-process tick gate: a slow tick spun inside the timed room tick
// of the CHILD process must be seen by the samples that come back over IPC, and a normal one not.

let sim: RemoteSim | undefined;
afterEach(async () => {
  await sim?.stop();
  sim = undefined;
});

const MEASURED = 50;

async function measure(slowTickMs: number): Promise<number[]> {
  const start = RemoteSim.start as unknown as (
    count: number,
    options: { slowTickMs: number },
  ) => Promise<RemoteSim>;
  sim = await start(4, { slowTickMs });
  await sim.connectAll();
  await sim.joinAll();
  const samples: number[] = [];
  for (let i = 0; i < MEASURED; i++) samples.push((await sim.step()).whole);
  await sim.stop();
  sim = undefined;
  return samples;
}

describe('every step is exactly one real tick', () => {
  it('each step reports one room tick (kills: the tick count not reported)', async () => {
    sim = await RemoteSim.start(2);
    await sim.connectAll();
    await sim.joinAll();
    const timing = (await sim.step()) as { ticks?: number };
    expect(timing.ticks).toBe(1);
  }, 60_000);

  it('NEGATIVE: a child that fires no tick makes the step throw (kills: the fences passing with no tick)', async () => {
    const start = RemoteSim.start as unknown as (
      count: number,
      options: { skipTick: boolean },
    ) => Promise<RemoteSim>;
    sim = await start(2, { skipTick: true });
    await sim.connectAll();
    await expect(sim.step()).rejects.toThrow(/tick/);
  }, 60_000);
});

describe('the timed process reports what it measures', () => {
  it('NEGATIVE: a 6 ms tick inside the server child fails the gate (kills: whole = 0, slowTickMs ignored)', async () => {
    const samples = await measure(6);
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(6);
    expect(tickTimeFailures(samples, MEASURED)).toEqual([expect.stringContaining('over 5 ms')]);
  }, 60_000);

  it('the same run without the slow tick is well under 5 ms', async () => {
    const samples = await measure(0);
    expect(samples).toHaveLength(MEASURED);
    expect(p50(samples)).toBeLessThan(5);
    expect(Math.max(...samples)).toBeGreaterThan(0);
  }, 60_000);
});
