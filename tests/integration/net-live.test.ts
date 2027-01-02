import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeClientFrame, quantise } from '@stansworld/protocol';
import { Sim, seeded, type Rig } from './net-kit';
import { startWs, type WsFixture } from './ws-harness';

let fx: WsFixture;
let sim: Sim;

async function boot(options: Parameters<typeof startWs>[0] = {}): Promise<void> {
  await fx?.stop();
  fx = await startWs(options);
  sim = new Sim(fx);
}
beforeEach(async () => {
  await boot();
});
afterEach(async () => {
  sim.dispose();
  await fx.stop();
});

const STILL = { dirX: 0, dirZ: 0, run: false, jump: false };
const corrections = (rig: Rig) => rig.events.filter((e) => e.type === 'correct');
const moves = (rig: Rig) => rig.io.sentLog.filter((m) => m.type === 'MOVE');

function welcomeAt(rig: Rig): number {
  const i = rig.io.receivedLog.findIndex((m) => m.type === 'WELCOME');
  return rig.io.receivedAt[i];
}

describe('CORRECT', () => {
  it('is applied at once and answered by a MOVE for the corrected position, even standing still', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    expect(moves(rig)).toHaveLength(0);
    // a teleport; no frame() is running, so the client itself is standing still
    rig.sockets[0].send(
      encodeClientFrame([
        { type: 'MOVE', x: quantise(150), z: quantise(300), heading: 0, state: 2 },
      ]),
    );
    await sim.until(() => corrections(rig).length === 1, 'CORRECT');
    const fixed = corrections(rig)[0];
    if (fixed.type !== 'correct') throw new Error('not a correction');
    expect(fixed.x).toBeLessThan(110);
    expect(rig.client.player.x).toBeCloseTo(fixed.x, 5);
    expect(rig.client.player.z).toBeCloseTo(fixed.z, 5);
    const resync = moves(rig).at(-1);
    expect(resync).toMatchObject({ type: 'MOVE', x: quantise(fixed.x), z: quantise(fixed.z) });
    // the answer is the client's own MOVE: the server takes it and never corrects or kicks again
    await sim.advance(8_000);
    expect(corrections(rig)).toHaveLength(1);
    expect(rig.client.state.kind).toBe('world');
    expect(fx.app.room.awakeById.size).toBe(1);
  });

  it('honest play is never corrected: walking, a running jump, turns and a 1.5 s stall', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    let dir = { dirX: 0, dirZ: -1, run: true, jump: false };
    rig.hook = (dt) => {
      rig.client.frame(dt, dir);
    };
    const script: [number, typeof dir][] = [
      [3_000, { dirX: 0, dirZ: -1, run: false, jump: false }],
      [4_000, { dirX: 0, dirZ: -1, run: true, jump: false }],
      [1_500, { dirX: 0, dirZ: -1, run: true, jump: true }],
      [3_000, { dirX: -1, dirZ: 0, run: true, jump: false }],
      [3_000, { dirX: 0, dirZ: 1, run: false, jump: false }],
      [2_000, STILL],
    ];
    const start = { x: rig.client.player.x, z: rig.client.player.z };
    for (const [ms, intent] of script) {
      dir = intent;
      await sim.advance(ms, 50);
    }
    // a 1.5 s stall: no frame at all, then one frame that covers it
    rig.hook = undefined;
    await sim.advance(1_500);
    dir = { dirX: 0, dirZ: -1, run: true, jump: false };
    rig.client.frame(1_500, dir);
    rig.hook = (dt) => {
      rig.client.frame(dt, dir);
    };
    await sim.advance(3_000, 50);
    expect(corrections(rig)).toEqual([]);
    expect(
      Math.hypot(rig.client.player.x - start.x, rig.client.player.z - start.z),
    ).toBeGreaterThan(10);
    expect(rig.client.state.kind).toBe('world');
    for (const m of moves(rig)) {
      if (m.type !== 'MOVE') continue;
      expect(m.state).toBeLessThan(8);
    }
  });

  it('sends MOVEs at most 10 a second, only on change, never a bit above the motion value', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    rig.hook = (dt) => {
      rig.client.frame(dt, { dirX: 0, dirZ: -1, run: true, jump: false });
    };
    await sim.advance(3_000, 10);
    rig.hook = (dt) => {
      rig.client.frame(dt, STILL);
    };
    await sim.advance(3_000, 10);
    const all = rig.io.sentLog
      .map((m, i) => ({ m, at: rig.io.sentAt[i] }))
      .filter((e) => e.m.type === 'MOVE');
    expect(all.length).toBeGreaterThan(20);
    for (let i = 1; i < all.length; i++)
      expect(all[i].at - all[i - 1].at).toBeGreaterThanOrEqual(100);
    // the stop is one MOVE; standing afterwards sends nothing
    const last = all.at(-1)!.at;
    expect(last).toBeLessThan(rig.timers.now - 2_000);
    for (const { m } of all) {
      if (m.type === 'MOVE') expect(m.state & ~7).toBe(0);
    }
  });
});

describe('keep-alive', () => {
  it('HEARTBEAT at 20, 40, 60, 80, 100 s, one PING at 60 s and its PONG in the first 110 s', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    const t0 = welcomeAt(rig);
    // the server sleeps an idle character after 120 s; the run ends before that
    await sim.advance(110_000 - (rig.timers.now - t0), 500);
    const at = (type: string) =>
      rig.io.sentLog
        .map((m, i) => ({ m, t: rig.io.sentAt[i] - t0 }))
        .filter((e) => e.m.type === type)
        .map((e) => e.t);
    expect(at('HEARTBEAT')).toEqual([20_000, 40_000, 60_000, 80_000, 100_000]);
    expect(at('ACTIVE')).toEqual([]);
    expect(at('PING')).toEqual([60_000]);
    const pongs = rig.io.receivedLog.filter((m) => m.type === 'PONG');
    expect(pongs).toHaveLength(1);
    expect(rig.client.state.kind).toBe('world');
  });

  it('ACTIVE replaces HEARTBEAT only in an interval with real input', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    const t0 = welcomeAt(rig);
    await sim.advance(10_000 - (rig.timers.now - t0), 500);
    rig.activity.note('key');
    await sim.advance(50_000, 500);
    rig.activity.note('look');
    await sim.advance(40_000, 500);
    const kinds = rig.io.sentLog
      .map((m, i) => ({ m, t: Math.round((rig.io.sentAt[i] - t0) / 1000) }))
      .filter((e) => e.m.type === 'ACTIVE' || e.m.type === 'HEARTBEAT')
      .map((e) => `${e.t}:${e.m.type}`);
    expect(kinds).toEqual([
      '20:ACTIVE',
      '40:HEARTBEAT',
      '60:HEARTBEAT',
      '80:ACTIVE',
      '100:HEARTBEAT',
    ]);
  });

  it('idle with only HEARTBEATs the server puts the character to sleep at 120 s; with input it stays', async () => {
    const p = await fx.player('Ada');
    const q = await fx.player('Bea');
    const idle = sim.rig(p.client.cookie);
    const busy = sim.rig(q.client.cookie);
    await sim.enter(idle, p.ids[0]);
    await sim.enter(busy, q.ids[0]);
    // 100 ms steps: the server's idle deadline passes at a tick, before the client's next timer,
    // so no frame is sent into a socket the server has just closed
    for (let i = 0; i < 7; i++) {
      busy.activity.note('wheel');
      await sim.advance(20_000, 100);
    }
    expect(idle.client.state).toEqual({ kind: 'asleep', cause: 'asleep' });
    expect(busy.client.state.kind).toBe('world');
  }, 120_000);
});

describe('interpolation against the real server', () => {
  it('a 5 m/s runner seen at 100 ± 50 ms delay is drawn at 3.5 to 6.5 m/s (1 s windows)', async () => {
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const runner = sim.rig(a.client.cookie);
    const watcher = sim.rig(b.client.cookie);
    await sim.enter(runner, a.ids[0]);
    await sim.enter(watcher, b.ids[0]);
    await sim.until(() => watcher.client.view.players.size === 1, 'ENTER');
    const random = seeded(7);
    watcher.delay = () => 50 + random() * 100;
    const track: { t: number; x: number; z: number }[] = [];
    runner.hook = (dt) => {
      runner.client.frame(dt, { dirX: 0, dirZ: -1, run: true, jump: false });
    };
    watcher.hook = (dt) => {
      const drawn = watcher.client.remotePoses(dt)[0];
      if (drawn) track.push({ t: watcher.timers.now, ...drawn.pose });
    };
    await sim.advance(14_000, 20);
    const settled = track.filter((s) => s.t > 3_000);
    expect(settled.length).toBeGreaterThan(400);
    const speeds: number[] = [];
    for (let i = 0; i < settled.length; i++) {
      const j = settled.findIndex((s) => s.t >= settled[i].t + 1_000);
      if (j < 0) break;
      const dt = (settled[j].t - settled[i].t) / 1000;
      speeds.push(Math.hypot(settled[j].x - settled[i].x, settled[j].z - settled[i].z) / dt);
    }
    expect(speeds.length).toBeGreaterThan(300);
    expect(Math.min(...speeds)).toBeGreaterThanOrEqual(3.5);
    expect(Math.max(...speeds)).toBeLessThanOrEqual(6.5);
    expect(corrections(runner)).toEqual([]);
  });
});
