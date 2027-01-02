import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Sim } from './net-kit';
import { startWs, type WsFixture } from './ws-harness';

// The client's shortened timings (NetDeps.timings, the override a test build passes): each takes
// effect, and the defaults still hold without it.

let fx: WsFixture;
let sim: Sim;
beforeEach(async () => {
  fx = await startWs();
  sim = new Sim(fx);
});
afterEach(async () => {
  sim.dispose();
  await fx.stop();
});

const SHORT = { activityMs: 500, pingMs: 1_000, hiddenSleepMs: 3_000, graceMs: 2_000 };

describe('client timings', () => {
  it('the activity interval and the ping interval follow the override (and the defaults without)', async () => {
    const p = await fx.player('Ada', 'Bea');
    const short = sim.rig(p.client.cookie, { timings: SHORT });
    await sim.enter(short, p.ids[0]);
    const beats = short.count('HEARTBEAT');
    const pings = short.count('PING');
    await sim.advance(2_000);
    expect(short.count('HEARTBEAT') - beats).toBe(4);
    expect(short.count('PING') - pings).toBe(2);

    short.activity.note('key');
    await sim.advance(500);
    expect(short.count('ACTIVE')).toBe(1);

    const q = await fx.player('Cy');
    const normal = sim.rig(q.client.cookie);
    await sim.enter(normal, q.ids[0]);
    await sim.advance(2_000);
    expect(normal.count('HEARTBEAT')).toBe(0);
    expect(normal.count('PING')).toBe(0);
  });

  it('a hidden tab sleeps at the shortened time, not 100 ms before and not a tick after', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie, { timings: SHORT });
    await sim.enter(rig, p.ids[0]);
    rig.visibility.set(true);
    await sim.advance(2_900);
    expect(rig.count('SLEEP')).toBe(0);
    expect(rig.client.state.kind).toBe('world');
    await sim.advance(100);
    expect(rig.count('SLEEP')).toBe(1);
    await sim.until(() => rig.client.state.kind === 'asleep', 'Asleep');
    expect(rig.count('SLEEP')).toBe(1);
  });

  it('the RESUME grace ends exactly at the shortened time and leads to Title', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie, { timings: SHORT });
    await sim.enter(rig, p.ids[0]);
    let disconnectedAt: number | undefined;
    rig.client.subscribe((event) => {
      if (event.type === 'state' && event.state.kind === 'disconnected') {
        disconnectedAt ??= rig.timers.now;
      }
    });
    rig.blockConnect = true;
    rig.sockets[0].ws.terminate();
    await sim.until(() => rig.client.state.kind === 'disconnected', 'Disconnected');
    const start = disconnectedAt!;
    await sim.advance(start + SHORT.graceMs - 1 - rig.timers.now);
    expect(rig.timers.now).toBe(start + SHORT.graceMs - 1);
    expect(rig.client.state.kind).toBe('disconnected');
    await sim.advance(1);
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'grace_over' });
  });
});
