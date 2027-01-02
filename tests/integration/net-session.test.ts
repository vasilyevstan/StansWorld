import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeClientFrame } from '@stansworld/protocol';
import { Sim } from './net-kit';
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

const kinds = (states: { kind: string }[]): string[] => states.map((s) => s.kind);

describe('enter, sleep and wake', () => {
  it('HELLO, WELCOME, the resend and a synchronised clock lead to the world', async () => {
    const p = await fx.player('Ada', 'Bea', 'Cy');
    const rig = sim.rig(p.client.cookie);
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'start' });
    await sim.enter(rig, p.ids[0]);
    expect(kinds(rig.states)).toEqual(['loading', 'world']);
    expect(rig.client.clockSync.synced).toBe(true);
    const welcome = rig.events.find((e) => e.type === 'welcome');
    expect(welcome).toMatchObject({ resumed: false });
    // the two other characters of the player sleep at the capsule and are listed
    expect(
      rig.client.view
        .sleepers()
        .map((s) => s.id)
        .sort(),
    ).toEqual([p.ids[1], p.ids[2]].sort());
    expect(rig.count('HELLO')).toBe(1);
    expect(rig.count('RESUME')).toBe(0);
  });

  it('a tab hidden for 60 s sends SLEEP; BYE(asleep) leads to Asleep, and only HELLO wakes', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    rig.visibility.set(true);
    await sim.advance(59_900);
    expect(rig.count('SLEEP')).toBe(0);
    expect(rig.client.state.kind).toBe('world');
    await sim.until(() => rig.client.state.kind === 'asleep', 'Asleep');
    expect(rig.count('SLEEP')).toBe(1);
    expect(rig.client.state).toEqual({ kind: 'asleep', cause: 'asleep' });
    expect(fx.app.room.awakeById.size).toBe(0);

    // nothing wakes a sleeper by itself: no RESUME, no HELLO, however long it lies there
    await sim.advance(40_000);
    expect(rig.client.state.kind).toBe('asleep');
    expect(rig.count('HELLO')).toBe(1);
    expect(rig.count('RESUME')).toBe(0);

    rig.client.wake();
    await sim.until(() => rig.client.state.kind === 'world', 'the world again');
    expect(rig.count('HELLO')).toBe(2);
    expect(fx.app.room.awakeById.size).toBe(1);
  });

  it('a tab shown again within the minute cancels the sleep', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    rig.visibility.set(true);
    await sim.advance(30_000);
    rig.visibility.set(false);
    await sim.advance(50_000);
    expect(rig.count('SLEEP')).toBe(0);
    expect(rig.client.state.kind).toBe('world');
  });

  it('a tab that is already hidden when WELCOME arrives starts its minute then', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    rig.visibility.set(true);
    await sim.enter(rig, p.ids[0]);
    await sim.advance(59_000);
    expect(rig.count('SLEEP')).toBe(0);
    await sim.advance(1_500);
    expect(rig.count('SLEEP')).toBe(1);
  });

  it('back to title sends SLEEP and the BYE(asleep) that follows leads to Title, never Asleep', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    rig.client.backToTitle();
    await sim.until(() => rig.client.state.kind === 'title', 'Title');
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'back' });
    expect(rig.count('SLEEP')).toBe(1);
    expect(kinds(rig.states)).not.toContain('asleep');
    expect(fx.app.room.awakeById.size).toBe(0);
    // and it can enter again
    rig.client.enter(p.ids[0]);
    await sim.until(() => rig.client.state.kind === 'world', 'the world again');
  });
});

describe('the BYE table', () => {
  it('busy: the same character held by a live socket; wake succeeds once that is gone', async () => {
    const p = await fx.player('Ada');
    const first = sim.rig(p.client.cookie);
    await sim.enter(first, p.ids[0]);
    const second = sim.rig(p.client.cookie);
    second.client.enter(p.ids[0]);
    await sim.until(() => second.client.state.kind === 'busy', 'Busy');
    expect(first.client.state.kind).toBe('world');

    first.client.dispose();
    await sim.until(() => fx.app.net.inspect().length === 0, 'the first socket to be gone');
    second.client.wake();
    await sim.until(() => second.client.state.kind === 'world', 'the takeover');
    expect(kinds(second.states)).toEqual(['loading', 'busy', 'loading', 'world']);
  });

  it('full: the awake limit; wake succeeds when a place frees', async () => {
    await boot({ maxAwake: 1 });
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const ra = sim.rig(a.client.cookie);
    await sim.enter(ra, a.ids[0]);
    const rb = sim.rig(b.client.cookie);
    rb.client.enter(b.ids[0]);
    await sim.until(() => rb.client.state.kind === 'full', 'Full');
    rb.client.wake();
    await sim.until(() => rb.client.state.kind === 'full' && rb.count('HELLO') === 2, 'Full again');
    ra.client.backToTitle();
    await sim.until(() => ra.client.state.kind === 'title', 'a free place');
    rb.client.wake();
    await sim.until(() => rb.client.state.kind === 'world', 'the world');
  });

  it("unavailable: another player's character is Title, and the room never shows it", async () => {
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const rb = sim.rig(b.client.cookie);
    rb.client.enter(a.ids[0]);
    await sim.until(() => rb.client.state.kind === 'title', 'Title');
    expect(rb.client.state).toEqual({ kind: 'title', cause: 'unavailable' });
    expect(kinds(rb.states)).toEqual(['loading', 'title']);
  });

  it('restart: the server stopping leaves the client Asleep with the restart cause, no grace', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    await fx.app.stop();
    await sim.until(() => rig.client.state.kind === 'asleep', 'Asleep');
    expect(rig.client.state).toEqual({ kind: 'asleep', cause: 'restart' });
    expect(rig.count('RESUME')).toBe(0);
    await sim.advance(20_000);
    expect(rig.count('RESUME')).toBe(0);
    expect(rig.client.state.kind).toBe('asleep');
  });

  it('kicked: a cheat the client never answers ends Asleep with the kicked cause', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    rig.delay = () => 6_000;
    // a teleport the server corrects; the answer reaches the client only after the 5 s rule fired
    rig.sockets[0].send(
      encodeClientFrame([{ type: 'MOVE', x: 64 * 900, z: 64 * 900, heading: 0, state: 2 }]),
    );
    await sim.advance(6_500);
    await sim.until(() => rig.client.state.kind === 'asleep', 'Asleep');
    expect(rig.client.state).toEqual({ kind: 'asleep', cause: 'kicked' });
    expect(rig.events.some((e) => e.type === 'correct')).toBe(true);
    expect(rig.count('RESUME')).toBe(0);
  });
});
