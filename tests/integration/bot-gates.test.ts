import { afterEach, describe, expect, it } from 'vitest';
import {
  BANDS,
  idleFailures,
  movingUpFailures,
  moverFailures,
  sleeperFailures,
  healthFailures,
  type Band,
  type Bot,
  type Decode,
} from '../../tools/bots';
import { decodeServerFrame } from '@stansworld/protocol';
import { Sim } from './bot-sim';

// The bandwidth gates of plan section 6 over real sockets: bots on the injected clock, every byte
// counted at the bot including the WebSocket framing.

let sim: Sim | undefined;
afterEach(async () => {
  await sim?.stop();
  sim = undefined;
});

const SECOND = 1000;

async function movers(count: number, options: { sleepers?: number } = {}) {
  sim = await Sim.start({
    bots: count + 1,
    walk: true,
    ...options,
    bot: (i) => (i === 0 ? {} : {}),
  });
  await sim.connectAll();
  await sim.joinAll();
  return sim;
}

// Observer bot 0 watches; the others walk. Steps past the join burst, then measures 10 s.
async function measureWindow(s: Sim, warmMs = 12 * SECOND, ms = 10 * SECOND) {
  await s.run(warmMs);
  // Every bot has its profiles, so the window holds the steady state only.
  await s.runUntil(() => s.bots.every((b) => b.profilesSettled()), 'every profile');
  const from = s.now;
  await s.run(ms);
  return s.bots[0].meter.tally(from, from + ms);
}

describe('idle gate', () => {
  it('an idle awake bot: exact counts over 110 s and the steady rates', async () => {
    sim = await Sim.start({ bots: 1 });
    await sim.connectAll();
    await sim.joinAll();
    await sim.run(1000);
    const bot = sim.bots[0];
    await sim.run(110 * SECOND);
    expect(healthFailures(bot)).toEqual([]);
    expect(idleFailures(bot.meter, bot.sessionStartedAt)).toEqual([]);
    const w = bot.meter.tally(bot.sessionStartedAt, bot.sessionStartedAt + 110 * SECOND);
    expect(w.up.byType).toEqual({ HEARTBEAT: 5, PING: 1 });
    expect(w.up.bytes).toBe(5 * 7 + 11);
    expect(w.down.byType).toEqual({ PONG: 1 });
    expect(w.down.bytes).toBe(13);
  }, 120_000);

  it('NEGATIVE: a bot that sends nothing fails the idle gate', async () => {
    sim = await Sim.start({ bots: 1, bot: () => ({ sender: false }) });
    await sim.connectAll();
    await sim.joinAll();
    await sim.run(110 * SECOND + 1000);
    const bot = sim.bots[0];
    const failures = idleFailures(bot.meter, bot.sessionStartedAt);
    expect(failures).toContain('HEARTBEAT up: 0, expected 5');
    expect(failures).toContain('PING up: 0, expected 1');
    expect(failures.some((f) => f.startsWith('idle up B/s'))).toBe(true);
  }, 120_000);
});

describe('moving upstream gate', () => {
  it('a walking bot sends MOVE at 10 Hz: 130 B/s', async () => {
    const s = await movers(1);
    const w = await measureWindow(s);
    expect(movingUpFailures(w)).toEqual([]);
    expect(w.up.byType.MOVE).toBe(100);
    expect(w.up.bytes).toBe(1300 + 7 * (w.up.byType.ACTIVE ?? 0));
    expect(w.up.byType.ACTIVE).toBe(1);
  });

  it('the bot walks at 2.5 m/s: 25 m of path in 10 s, 0.25 m per MOVE', async () => {
    const s = await movers(1);
    const bot = s.bots[0];
    let path = 0;
    let last = bot.z;
    for (let i = 0; i < 100; i++) {
      await s.step();
      path += Math.abs(bot.z - last);
      last = bot.z;
    }
    expect(path).toBeGreaterThan(24.9);
    expect(path).toBeLessThan(25.1);
  });

  it('NEGATIVE: a bot that sends nothing fails the moving gate', async () => {
    sim = await Sim.start({ bots: 1, walk: true, bot: () => ({ sender: false }) });
    await sim.connectAll();
    await sim.joinAll();
    const w = await measureWindow(sim);
    expect(movingUpFailures(w).length).toBeGreaterThan(0);
  });
});

describe.each([
  ['20 movers', 20, BANDS.movers20, 14700],
  ['31 movers', 31, BANDS.movers31, 22400],
] as const)('downstream gate, %s', (_label, count, band: Band, bytes) => {
  it('is on the calculated figure', async () => {
    const s = await movers(count);
    const w = await measureWindow(s);
    expect(moverFailures(s.bots[0].meter, w, count, band)).toEqual([]);
    expect(healthFailures(s.bots[0])).toEqual([]);
    expect(w.down.bytes).toBe(bytes);
    expect(w.moverTotal).toBe(count * 100);
  }, 120_000);
});

// The 10 s gate for every viewer: a gate that samples some receivers misses a starved one. A failure
// names the viewer (1-based).
export function viewerFailures(
  bots: readonly Bot[],
  from: number,
  to: number,
  movers: number,
  band: Band,
): string[] {
  const failures: string[] = [];
  bots.forEach((bot, i) => {
    const own = bot.meter.tally(from, to);
    for (const f of moverFailures(bot.meter, own, movers, band))
      failures.push(`viewer ${i + 1}: ${f}`);
    for (const f of healthFailures(bot)) failures.push(`viewer ${i + 1}: ${f}`);
  });
  return failures;
}

describe('swarm gate', () => {
  it('100 bots, each seeing 99 movers: 7.00 KB/s, every viewer', async () => {
    const s = await movers(99);
    const w = await measureWindow(s);
    expect(s.bots).toHaveLength(100);
    expect(viewerFailures(s.bots, w.fromMs, w.toMs, 99, BANDS.swarm100)).toEqual([]);
    for (const [i, bot] of s.bots.entries()) {
      const own = bot.meter.tally(w.fromMs, w.toMs);
      expect(own.down.bytes, `viewer ${i + 1} ${JSON.stringify(own.down.byType)}`).toBe(70000);
    }
    // What every viewer holds is what the server holds (real-wire coordinates, slot by slot).
    for (const [i, bot] of s.bots.entries()) {
      expect(bot.world.players.size, `viewer ${i + 1}`).toBe(99);
      for (const [slot, known] of bot.world.players) {
        const truth = s.fx.app.room.awakeById.get(known.id)!.validator.authority;
        expect([i + 1, slot, known.x, known.z]).toEqual([i + 1, slot, truth.x, truth.z]);
      }
    }
  }, 300_000);

  it('NEGATIVE: one viewer whose UPDATEs are suppressed fails the gate and is named', async () => {
    const dropUpdates: Decode = (bytes) =>
      decodeServerFrame(bytes).filter((m) => m.type !== 'UPDATE');
    sim = await Sim.start({
      bots: 21,
      walk: true,
      bot: (i) => (i === 20 ? { decode: dropUpdates } : {}),
    });
    await sim.connectAll();
    await sim.joinAll();
    const w = await measureWindow(sim);
    const failures = viewerFailures(sim.bots, w.fromMs, w.toMs, 20, BANDS.movers20);
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((f) => f.startsWith('viewer 21:'))).toBe(true);
  }, 120_000);
});

describe('sleepers in view', () => {
  it('cost nothing beyond the keep-alive', async () => {
    sim = await Sim.start({ bots: 1, sleepers: 40 });
    await sim.connectAll();
    await sim.joinAll();
    await sim.run(5 * SECOND);
    const bot = sim.bots[0];
    const from = sim.now;
    await sim.run(60 * SECOND);
    expect(bot.world.sleeperCount).toBeGreaterThan(0);
    const w = bot.meter.tally(from, from + 60 * SECOND);
    expect(sleeperFailures(w, bot.world.sleeperCount)).toEqual([]);
  }, 120_000);
});

describe('negative controls for the records', () => {
  it('a codec that under-counts records fails the downstream gate', async () => {
    const dropLast: Decode = (bytes) => {
      const out = decodeServerFrame(bytes);
      return out.map((m) =>
        m.type === 'UPDATE' && m.movers.length > 1 ? { ...m, movers: m.movers.slice(0, -1) } : m,
      );
    };
    sim = await Sim.start({
      bots: 21,
      walk: true,
      bot: (i) => (i === 0 ? { decode: dropLast } : {}),
    });
    await sim.connectAll();
    await sim.joinAll();
    const w = await measureWindow(sim);
    const failures = moverFailures(sim.bots[0].meter, w, 20, BANDS.movers20);
    expect(failures.length).toBeGreaterThan(0);
    expect(healthFailures(sim.bots[0])).not.toEqual([]);
  }, 120_000);
});
