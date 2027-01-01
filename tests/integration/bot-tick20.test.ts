import { afterEach, describe, expect, it, vi } from 'vitest';

// A server build that ticks at 20 Hz: the protocol's tick constants are 50 ms here, so the room,
// the net tick and the UPDATE stamp all run at twice the rate while the bots keep their literal
// 100 ms cadence.
vi.mock('@stansworld/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stansworld/protocol')>();
  return { ...actual, TICK_MS: 50, TICK_RATE_HZ: 20 };
});

import { BANDS, moverFailures } from '../../tools/bots';
import { Sim } from './bot-sim';

let sim: Sim | undefined;
afterEach(async () => {
  await sim?.stop();
  sim = undefined;
});

describe('NEGATIVE: a 20 Hz server build', () => {
  it('fails the records and tick gates', async () => {
    sim = await Sim.start({ bots: 21, walk: true });
    expect(sim.period).toBe(50);
    await sim.connectAll();
    await sim.joinAll();
    await sim.run(12_000);
    const from = sim.now;
    await sim.run(10_000);
    const bot = sim.bots[0];
    const w = bot.meter.tally(from, from + 10_000);
    const failures = moverFailures(bot.meter, w, 20, BANDS.movers20);
    expect(failures.filter((f) => f.startsWith('the tick advanced'))).toHaveLength(1);
    // The stamp advances 200 per 10 s, which wraps to -56 against the client's 100 ms tick.
    expect(failures.join('\n')).toMatch(/advanced -56 per 10 s/);
  }, 120_000);
});
