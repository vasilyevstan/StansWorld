import { afterEach, describe, expect, it } from 'vitest';
import { p50, tickTimeFailures } from '../../tools/bots';
import { RemoteSim, downstreamShortfalls } from './bot-remote';

// The negative control of the out-of-process tick gate: a slow tick spun inside the timed room tick
// of the CHILD process must be seen by the samples that come back over IPC, and a normal one not.

let sim: RemoteSim | undefined;
afterEach(async () => {
  await sim?.stop();
  sim = undefined;
});

const MEASURED = 50;

async function measure(slowTickMs: number): Promise<number[]> {
  sim = await RemoteSim.start(4, { slowTickMs });
  await sim.connectAll();
  await sim.joinAll();
  const samples: number[] = [];
  for (let i = 0; i < MEASURED; i++) samples.push((await sim.step()).whole);
  await sim.stop();
  sim = undefined;
  return samples;
}

describe('downstreamShortfalls', () => {
  it('needs 85 % of 700 B per tick from every bot (kills: share or size loosened, a bot skipped)', () => {
    const need = 0.85 * 700 * 600;
    expect(downstreamShortfalls([0, 0], [need, need], 600)).toEqual([]);
    expect(downstreamShortfalls([10, 0], [10 + need, need - 1], 600)).toEqual([
      `bot 1 read ${need - 1} B in 600 ticks, needs ${need} B`,
    ]);
    expect(downstreamShortfalls([0], [0], 600)).toHaveLength(1);
  });
});

describe('a walking swarm in the timed process is really served', () => {
  it('each of 10 bots reads the movers it sees (kills: the server clock not advancing, bots not walking)', async () => {
    sim = await RemoteSim.start(10);
    await sim.connectAll();
    await sim.joinAll();
    for (let i = 0; i < 20; i++) await sim.step();
    const before = sim.bots.map((b) => b.connWireDown);
    for (let i = 0; i < 100; i++) await sim.step();
    const after = sim.bots.map((b) => b.connWireDown);
    // 9 movers at about 7 B a tick each, less the 15 % the gate allows.
    for (let i = 0; i < before.length; i++) {
      expect(after[i] - before[i]).toBeGreaterThanOrEqual(0.85 * 9 * 7 * 100);
    }
  }, 60_000);
});

describe('every step is exactly one real tick', () => {
  it('each step reports one room tick (kills: the tick count not reported)', async () => {
    sim = await RemoteSim.start(2);
    await sim.connectAll();
    await sim.joinAll();
    const timing = (await sim.step()) as { ticks?: number };
    expect(timing.ticks).toBe(1);
  }, 60_000);

  it('NEGATIVE: a child that fires no tick makes the step throw (kills: the fences passing with no tick)', async () => {
    const options = { skipTick: true } as { slowTickMs?: number };
    sim = await RemoteSim.start(2, options);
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
