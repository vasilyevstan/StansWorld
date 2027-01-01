import { afterEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '@stansworld/protocol';
import { BotWorld } from '../../tools/bots';
import { Sim } from './bot-sim';

let sim: Sim | undefined;
afterEach(async () => {
  await sim?.stop();
  sim = undefined;
});

const SECOND = 1000;

describe('BotWorld: a WELCOME starts a session', () => {
  it('clears every cell, player, profile and request, and rebuilds from the resend', () => {
    const world = new BotWorld();
    const enter = { type: 'ENTER', slot: 3, id: 9, revision: 1 } as unknown as ServerMessage;
    world.apply(enter);
    world.apply({ type: 'CELL', cell: 5, overflow: 0, sleepers: [] } as ServerMessage);
    world.apply({ type: 'PROFILE', id: 9, revision: 1, name: 'A' } as unknown as ServerMessage);
    world.requested.add(11);
    expect([world.players.size, world.cells.size, world.profiles.size]).toEqual([1, 1, 1]);
    world.apply({ type: 'WELCOME' } as ServerMessage);
    expect([
      world.players.size,
      world.cells.size,
      world.profiles.size,
      world.requested.size,
    ]).toEqual([0, 0, 0, 0]);
    expect(world.sessions).toBe(1);
  });
});

describe('bots over a real socket', () => {
  it('ask for what they draw and never twice', async () => {
    sim = await Sim.start({ bots: 3, walk: true });
    await sim.connectAll();
    await sim.joinAll();
    await sim.runUntil(() => sim!.bots.every((b) => b.profilesSettled()), 'profiles');
    for (const bot of sim.bots) {
      expect(bot.world.profiles.size).toBe(2);
      const w = bot.meter.tally(0, Number.MAX_SAFE_INTEGER);
      expect(w.down.byType.PROFILE).toBe(2);
    }
  });

  it('SLEEP when the tab is hidden and HELLO again when it is visible: a new session', async () => {
    sim = await Sim.start({ bots: 2, walk: true });
    await sim.connectAll();
    await sim.joinAll();
    await sim.run(2 * SECOND);
    const [a, b] = sim.bots;
    expect(a.world.players.size).toBe(1);
    a.hide();
    await sim.run(SECOND);
    expect(a.meter.ups.some((u) => u.type === 'SLEEP')).toBe(true);
    const sentWhileHidden = a.meter.ups.length;
    await sim.run(5 * SECOND);
    expect(a.meter.ups.length).toBe(sentWhileHidden);
    expect(b.world.players.size).toBe(0);
    await sim.show(a);
    await sim.runUntil(() => a.welcomeCount === 2 && a.welcomed, 'the second WELCOME');
    expect(a.world.sessions).toBe(2);
    await sim.run(2 * SECOND);
    expect(a.world.players.size).toBe(1);
  }, 60_000);

  it('RESUME after a dropped connection inside the grace keeps the slot', async () => {
    sim = await Sim.start({ bots: 2, walk: true });
    await sim.connectAll();
    await sim.joinAll();
    await sim.run(2 * SECOND);
    const [a] = sim.bots;
    const slot = a.slot;
    a.drop();
    await sim.run(SECOND);
    await sim.connect(a, 'resume');
    await sim.runUntil(() => a.welcomeCount === 2 && a.welcomed, 'the WELCOME of the resume');
    expect(a.slot).toBe(slot);
    expect(a.world.sessions).toBe(2);
  }, 60_000);

  it('FAULT hold: a held sender is silent, then releases a burst at once', async () => {
    sim = await Sim.start({ bots: 1, walk: true });
    await sim.connectAll();
    await sim.joinAll();
    const [a] = sim.bots;
    await sim.run(SECOND);
    const base = a.meter.ups.filter((u) => u.type === 'MOVE').length;
    a.faults.hold = true;
    await sim.run(2 * SECOND);
    expect(a.meter.ups.filter((u) => u.type === 'MOVE').length).toBe(base);
    a.faults.hold = false;
    await sim.step();
    const burst = a.meter.ups.filter((u) => u.type === 'MOVE').length - base;
    expect(burst).toBeGreaterThanOrEqual(20);
  });

  it('FAULT delay: every frame is written the set time late', async () => {
    sim = await Sim.start({ bots: 1, walk: true });
    await sim.connectAll();
    await sim.joinAll();
    const [a] = sim.bots;
    await sim.run(SECOND);
    a.faults.delayMs = 300;
    const from = sim.now;
    await sim.run(2 * SECOND);
    const moves = a.meter.ups.filter((u) => u.type === 'MOVE' && u.t > from);
    // The first MOVE is generated one step after the fault is set and written DELAY later; every
    // later one keeps the 100 ms spacing. The window ends at from + 2,000, so the MOVEs written at
    // from + 100 k + 300 for k = 1..17 are inside it: 17 exactly, at 400, 500, ... 2,000.
    const DELAY = 300;
    const STEP = 100;
    const inWindow = (2 * SECOND - DELAY) / STEP;
    expect(moves.map((m) => m.t - from)).toEqual(
      Array.from({ length: inWindow }, (_, k) => DELAY + STEP * (k + 1)),
    );
  });

  it('FAULT silent loss: dropped frames never reach the server', async () => {
    sim = await Sim.start({ bots: 1, walk: true });
    await sim.connectAll();
    await sim.joinAll();
    const [a] = sim.bots;
    await sim.run(SECOND);
    a.faults.loseNext = 5;
    const sent = a.connFramesSent;
    await sim.run(SECOND);
    expect(a.faults.lost).toBe(5);
    expect(a.connFramesSent - sent).toBe(5);
    expect(a.errors).toEqual([]);
  });

  it('FAULT reader stall: a paused reader gets every byte once it reads again', async () => {
    sim = await Sim.start({ bots: 2, walk: true });
    await sim.connectAll();
    await sim.joinAll();
    const [a] = sim.bots;
    await sim.run(SECOND);
    sim.stall(a);
    const index = sim.bots.indexOf(a);
    const readAtStall = a.connWireDown;
    const writtenAtStall = sim.serverSockets[index].bytesWritten;
    await sim.run(3 * SECOND);
    // The server kept writing while the paused reader read nothing.
    expect(sim.serverSockets[index].bytesWritten).toBeGreaterThan(writtenAtStall);
    expect(a.connWireDown).toBe(readAtStall);
    sim.unstall(a);
    // No step: the bot sends nothing while it catches up, yet it reads every byte written.
    const sentAtResume = a.connFramesSent;
    await sim.fx.wait(
      () => sim!.serverSockets[index].bytesWritten - sim!.handshake[index] === a.connWireDown,
      'the stalled reader to catch up',
    );
    expect(a.connWireDown).toBeGreaterThan(readAtStall);
    expect(a.connFramesSent).toBe(sentAtResume);
  });

  it('an idle silent socket is cut by the server: a bot that sends nothing is gone at 45 s', async () => {
    sim = await Sim.start({ bots: 1, bot: () => ({ sender: false }) });
    await sim.connectAll();
    await sim.joinAll();
    await sim.run(50 * SECOND);
    await sim.fx.wait(() => sim!.bots[0].closed, 'the server to cut the silent socket');
    expect(sim.bots[0].closed).toBe(true);
  }, 60_000);
});
