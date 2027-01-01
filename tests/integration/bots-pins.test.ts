import { afterEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '@stansworld/protocol';
import { BotWorld } from '../../tools/bots';
import { Sim } from './bot-sim';

// Pins of client rules the bandwidth gates rest on. Each test names the mutant it kills.

const msg = (m: object): ServerMessage => m as unknown as ServerMessage;
const sleeper = (id: number) => ({ id, x: 10, z: 10, heading: 0, revision: 1 });

describe('BotWorld applies the server messages it tracks', () => {
  it('LEAVE removes that slot only (kills: LEAVE ignored)', () => {
    const world = new BotWorld();
    world.apply(msg({ type: 'ENTER', slot: 3, id: 9, revision: 1, x: 0, z: 0 }));
    world.apply(msg({ type: 'ENTER', slot: 4, id: 10, revision: 1, x: 0, z: 0 }));
    world.apply(msg({ type: 'LEAVE', slot: 3 }));
    expect([...world.players.keys()]).toEqual([4]);
  });

  it('CELL_DROP removes that cell only (kills: CELL_DROP ignored)', () => {
    const world = new BotWorld();
    world.apply(msg({ type: 'CELL', cell: 5, overflow: 0, sleepers: [sleeper(1)] }));
    world.apply(msg({ type: 'CELL', cell: 6, overflow: 0, sleepers: [sleeper(2)] }));
    world.apply(msg({ type: 'CELL_DROP', cell: 5 }));
    expect([...world.cells.keys()]).toEqual([6]);
    expect(world.sleeperCount).toBe(1);
  });

  it('FORGET removes that sleeper id from its cell and keeps the others (kills: FORGET ignored or too wide)', () => {
    const world = new BotWorld();
    world.apply(msg({ type: 'CELL', cell: 5, overflow: 0, sleepers: [sleeper(1), sleeper(2)] }));
    world.apply(msg({ type: 'FORGET', id: 1 }));
    expect(world.cells.get(5)?.map((s) => s.id)).toEqual([2]);
    world.apply(msg({ type: 'FORGET', id: 99 }));
    expect(world.sleeperCount).toBe(1);
  });

  it('asks for the 40 nearest sleepers, not the farthest (kills: sort reversed or unsorted)', () => {
    const world = new BotWorld();
    const sleepers = Array.from({ length: 50 }, (_, i) => ({
      ...sleeper(i + 1),
      x: (50 - i) * 10,
      z: 0,
    }));
    world.apply(msg({ type: 'CELL', cell: 5, overflow: 0, sleepers }));
    const asked = world.missingProfiles(0, 0);
    expect(asked).toHaveLength(40);
    // x falls with the id, so the nearest are ids 50 down to 11.
    expect([...asked].sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 11));
  });

  it('an id already requested is not requested again (kills: requested ids not filtered)', () => {
    const world = new BotWorld();
    world.apply(msg({ type: 'ENTER', slot: 3, id: 9, revision: 1, x: 0, z: 0 }));
    expect(world.missingProfiles(0, 0)).toEqual([9]);
    world.requested.add(9);
    expect(world.missingProfiles(0, 0)).toEqual([]);
    world.apply(msg({ type: 'PROFILE', id: 9, revision: 1, name: 'A' }));
    expect(world.requested.has(9)).toBe(false);
    expect(world.missingProfiles(0, 0)).toEqual([]);
  });
});

let sim: Sim | undefined;
afterEach(async () => {
  await sim?.stop();
  sim = undefined;
});

const SECOND = 1000;
const count = (bot: { meter: { ups: { type: string }[] } }, type: string): number =>
  bot.meter.ups.filter((u) => u.type === type).length;

describe('bot client rules over a real socket', () => {
  it('keeps at least 250 ms between PROFILE_REQs (kills: the gap removed)', async () => {
    sim = await Sim.start({ bots: 60, walk: true });
    await sim.connectAll();
    await sim.joinAll();
    await sim.runUntil(() => sim!.bots.every((b) => b.profilesSettled()), 'every profile');
    const times = sim.bots[0].meter.ups.filter((u) => u.type === 'PROFILE_REQ').map((u) => u.t);
    expect(times.length).toBeGreaterThanOrEqual(2);
    // The server accepts 4 PROFILE_REQ per second (plan section 6): at least 250 ms apart.
    for (let i = 1; i < times.length; i++) {
      expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(250);
    }
  }, 120_000);

  it('answers a CORRECT with one resync MOVE (kills: the resync dropped)', async () => {
    sim = await Sim.start({ bots: 1 });
    await sim.connectAll();
    await sim.joinAll();
    const [bot] = sim.bots;
    await sim.run(SECOND);
    expect(count(bot, 'MOVE')).toBe(0);
    bot.moveTo(bot.x + 60, bot.z);
    await sim.runUntil(() => bot.corrects.length > 0, 'the CORRECT');
    await sim.run(SECOND);
    expect(bot.corrects.length).toBe(1);
    expect(count(bot, 'MOVE')).toBe(2);
  }, 60_000);

  it('sends one idle MOVE when it stops walking, then no more (kills: the idle MOVE dropped)', async () => {
    sim = await Sim.start({ bots: 1, walk: true });
    await sim.connectAll();
    await sim.joinAll();
    const [bot] = sim.bots;
    await sim.run(SECOND);
    const before = count(bot, 'MOVE');
    bot.stopWalking();
    expect(count(bot, 'MOVE')).toBe(before + 1);
    await sim.run(SECOND);
    expect(count(bot, 'MOVE')).toBe(before + 1);
  }, 60_000);
});
