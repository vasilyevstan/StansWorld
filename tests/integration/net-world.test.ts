import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { playerIdOf } from './harness';
import { Sim, pack, type Rig } from './net-kit';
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
const WALK_NORTH = { dirX: 0, dirZ: -1, run: true, jump: false };

// Walks a rig's player with the frame loop until `done` (virtual time, 100 ms frames).
async function runUntil(rig: Rig, done: () => boolean, what: string): Promise<void> {
  rig.hook = (dt) => {
    rig.client.frame(dt, WALK_NORTH);
  };
  await sim.until(done, what, 900);
  rig.hook = (dt) => {
    rig.client.frame(dt, { dirX: 0, dirZ: 0, run: false, jump: false });
  };
}

describe('two clients', () => {
  it('see each other: ENTER, UPDATE, LEAVE(0) beyond the hysteresis, SLEEP', async () => {
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const ra = sim.rig(a.client.cookie);
    const rb = sim.rig(b.client.cookie);
    await sim.enter(ra, a.ids[0]);
    expect(ra.client.view.players.size).toBe(0);
    await sim.enter(rb, b.ids[0]);
    await sim.until(() => ra.client.view.players.size === 1, 'ENTER on A');
    await sim.until(() => rb.client.view.players.size === 1, 'ENTER on B');

    // B walks north: A gets UPDATEs and draws it moving
    const startZ = rb.client.player.z;
    await runUntil(rb, () => rb.client.player.z < startZ - 20, 'B to walk 20 m');
    await sim.step();
    const drawn = ra.client.remotePoses(0);
    expect(drawn).toHaveLength(1);
    expect(drawn[0].pose.z).toBeLessThan(startZ - 5);
    expect(ra.client.view.players.size).toBe(1);

    // beyond 3 cells the server sends LEAVE(0) to both
    await runUntil(rb, () => ra.client.view.players.size === 0, 'LEAVE(0) on A');
    await sim.until(() => rb.client.view.players.size === 0, 'LEAVE(0) on B');
    expect(ra.client.state.kind).toBe('world');
  });

  it('SLEEP of a peer turns it into a sleeper at its place', async () => {
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const ra = sim.rig(a.client.cookie);
    const rb = sim.rig(b.client.cookie);
    await sim.enter(ra, a.ids[0]);
    await sim.enter(rb, b.ids[0]);
    await sim.until(() => ra.client.view.players.size === 1, 'ENTER on A');
    rb.client.backToTitle();
    await sim.until(() => ra.client.view.players.size === 0, 'the peer to leave the awake list');
    await sim.until(
      () => ra.client.view.sleepers().some((s) => s.id === b.ids[0]),
      'the peer as a sleeper',
    );
  });

  it('FORGET removes a listed sleeper that was deleted', async () => {
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const ra = sim.rig(a.client.cookie);
    await sim.enter(ra, a.ids[0]);
    expect(ra.client.view.sleepers().map((s) => s.id)).toContain(b.ids[0]);
    expect(fx.app.store.deleteAsleepCharacter(playerIdOf(b.client), b.ids[0])).toBe('deleted');
    fx.app.room.refreshSleeper(b.ids[0]);
    await sim.until(
      () => !ra.client.view.sleepers().some((s) => s.id === b.ids[0]),
      'FORGET of the sleeper',
    );
  });
});

describe('reload takeover', () => {
  it('the same character keeps its position', async () => {
    const p = await fx.player('Ada');
    const first = sim.rig(p.client.cookie);
    await sim.enter(first, p.ids[0]);
    const z0 = first.client.player.z;
    await runUntil(first, () => first.client.player.z < z0 - 12, 'a walk');
    await sim.advance(500);
    const where = { x: first.client.player.x, z: first.client.player.z };
    first.client.dispose();
    await sim.until(() => fx.app.net.inspect().length === 0, 'the old socket to be gone');

    const second = sim.rig(p.client.cookie);
    await sim.enter(second, p.ids[0]);
    const welcome = second.events.find((e) => e.type === 'welcome');
    expect(welcome).toMatchObject({ resumed: false });
    if (welcome?.type !== 'welcome') throw new Error('no welcome');
    expect(Math.hypot(welcome.x - where.x, welcome.z - where.z)).toBeLessThan(1.5);
    expect(fx.app.room.awakeById.size).toBe(1);
  });

  it('a different character puts the awake one to sleep first', async () => {
    const p = await fx.player('Ada', 'Bea');
    const watcher = await fx.player('Cy');
    const first = sim.rig(p.client.cookie);
    await sim.enter(first, p.ids[0]);
    const seen = sim.rig(watcher.client.cookie);
    await sim.enter(seen, watcher.ids[0]);
    await sim.until(() => seen.client.view.players.size === 1, 'the first seen');
    first.client.dispose();
    await sim.until(() => fx.app.net.inspect().length === 1, 'the old socket to be gone');

    const second = sim.rig(p.client.cookie);
    await sim.enter(second, p.ids[1]);
    expect(fx.app.room.awakeById.has(p.ids[0])).toBe(false);
    expect(fx.app.room.awakeById.has(p.ids[1])).toBe(true);
    await sim.until(
      () => seen.client.view.sleepers().some((s) => s.id === p.ids[0]),
      'the first character asleep for the watcher',
    );
  });
});

describe('RESUME inside the grace', () => {
  async function dropped(options: Parameters<typeof startWs>[0] = {}) {
    await boot(options);
    const p = await fx.player('Ada', 'Bea');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    return { p, rig };
  }

  it('a lost socket goes Disconnected, RESUMEs at once and is back in the world', async () => {
    const { rig } = await dropped();
    rig.sockets[0].ws.terminate();
    await sim.until(() => rig.count('RESUME') === 1 && rig.client.state.kind === 'world', 'RESUME');
    expect(kinds(rig.states)).toEqual(['loading', 'world', 'disconnected', 'world']);
    expect(rig.count('HELLO')).toBe(1);
    expect(rig.count('RESUME')).toBe(1);
    const welcomes = rig.events.filter((e) => e.type === 'welcome');
    expect(welcomes).toHaveLength(2);
    expect(welcomes[1]).toMatchObject({ resumed: true });
  });

  it('into a full world it succeeds (the character still counts as awake)', async () => {
    const { rig } = await dropped({ maxAwake: 1 });
    rig.sockets[0].ws.terminate();
    await sim.until(() => rig.count('RESUME') === 1 && rig.client.state.kind === 'world', 'RESUME');
    expect(rig.count('RESUME')).toBe(1);
    expect(fx.app.room.awakeById.size).toBe(1);
  });

  it('for a character that was put to sleep meanwhile: BYE(asleep), Asleep, never a silent HELLO', async () => {
    const { p, rig } = await dropped();
    rig.blockConnect = true;
    rig.sockets[0].ws.terminate();
    await sim.until(() => rig.client.state.kind === 'disconnected', 'Disconnected');
    await sim.until(() => fx.app.net.inspect().length === 0, 'the socket to be gone');
    const other = sim.rig(p.client.cookie);
    await sim.enter(other, p.ids[1]);
    expect(fx.app.room.awakeById.has(p.ids[0])).toBe(false);
    rig.blockConnect = false;
    await sim.until(() => rig.client.state.kind === 'asleep', 'Asleep');
    expect(rig.client.state).toEqual({ kind: 'asleep', cause: 'asleep' });
    await sim.advance(30_000);
    expect(rig.count('HELLO')).toBe(1);
    expect(rig.client.state.kind).toBe('asleep');
  });

  it('for a character another live socket took over: BYE(busy), Busy', async () => {
    const { p, rig } = await dropped();
    rig.blockConnect = true;
    rig.sockets[0].ws.terminate();
    await sim.until(() => fx.app.net.inspect().length === 0, 'the socket to be gone');
    const other = sim.rig(p.client.cookie);
    await sim.enter(other, p.ids[0]);
    rig.blockConnect = false;
    await sim.until(() => rig.client.state.kind === 'busy', 'Busy');
    expect(rig.count('HELLO')).toBe(1);
    expect(other.client.state.kind).toBe('world');
  });

  it('for a character deleted meanwhile: BYE(unavailable), Title', async () => {
    const { p, rig } = await dropped();
    rig.blockConnect = true;
    rig.sockets[0].ws.terminate();
    await sim.until(() => fx.app.net.inspect().length === 0, 'the socket to be gone');
    const other = sim.rig(p.client.cookie);
    await sim.enter(other, p.ids[1]);
    expect(fx.app.store.deleteAsleepCharacter(playerIdOf(p.client), p.ids[0])).toBe('deleted');
    rig.blockConnect = false;
    await sim.until(() => rig.client.state.kind === 'title', 'Title');
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'unavailable' });
  });

  it('never after the grace: a network that stays down for 15 s ends in Title, and no RESUME follows', async () => {
    const { rig } = await dropped();
    rig.blockConnect = true;
    rig.sockets[0].ws.terminate();
    await sim.until(() => rig.client.state.kind === 'disconnected', 'Disconnected');
    await sim.advance(14_000);
    expect(rig.client.state.kind).toBe('disconnected');
    await sim.advance(1_500);
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'grace_over' });
    rig.blockConnect = false;
    const sockets = rig.sockets.length;
    await sim.advance(10_000);
    expect(rig.sockets.length).toBe(sockets);
    expect(rig.count('RESUME')).toBe(0);
    expect(rig.client.state.kind).toBe('title');
  });

  it('a hung attempt is replaced every second inside the grace', async () => {
    const { rig } = await dropped();
    rig.blockConnect = true;
    rig.sockets[0].ws.terminate();
    await sim.until(() => rig.client.state.kind === 'disconnected', 'Disconnected');
    await sim.advance(3_000);
    rig.blockConnect = false;
    await sim.until(() => rig.client.state.kind === 'world', 'the world again');
    expect(rig.count('RESUME')).toBe(1);
  });
});

describe('the session starts from nothing at WELCOME', () => {
  // B stands 3 cells from A: known to A only by the hysteresis, not announced to a fresh AOI.
  async function hysteresisPair() {
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const ra = sim.rig(a.client.cookie);
    const rb = sim.rig(b.client.cookie);
    await sim.enter(ra, a.ids[0]);
    await sim.enter(rb, b.ids[0]);
    await sim.until(() => ra.client.view.players.size === 1, 'ENTER on A');
    await runUntil(rb, () => rb.client.player.z < 110, 'B to walk 3 cells away');
    await sim.advance(1_000);
    expect(ra.client.view.players.size).toBe(1);
    return { a, ra, rb };
  }

  it('RESUME: the peer kept by the hysteresis is gone from the rebuilt view', async () => {
    const { ra } = await hysteresisPair();
    expect(ra.client.view.cells.size).toBeGreaterThan(0);
    ra.sockets[0].ws.terminate();
    await sim.until(() => ra.events.filter((e) => e.type === 'welcome').length === 2, 'RESUME');
    await sim.step();
    expect(ra.client.view.players.size).toBe(0);
    expect(ra.client.remotePoses(0)).toEqual([]);
  });

  it('takeover: a client that starts over has no stale cells of an earlier session', async () => {
    const { a, ra } = await hysteresisPair();
    ra.client.dispose();
    await sim.until(() => fx.app.net.inspect().length === 1, 'the old socket to be gone');
    const fresh = sim.rig(a.client.cookie);
    await sim.enter(fresh, a.ids[0]);
    await sim.step();
    expect(fresh.client.view.players.size).toBe(0);
  });

  it('HELLO on the same client object (sleep, then wake): the view is cleared, the hysteresis peer is not replayed', async () => {
    const { ra } = await hysteresisPair();
    ra.visibility.set(true);
    await sim.advance(60_000);
    await sim.until(() => ra.client.state.kind === 'asleep', 'Asleep');
    ra.visibility.set(false);
    ra.client.view.cells.set(255, { sleepers: new Map(), overflow: 3, seq: 0 });
    ra.client.wake();
    await sim.until(() => ra.client.state.kind === 'world', 'the world again');
    await sim.step();
    expect(ra.events.filter((e) => e.type === 'welcome')).toHaveLength(2);
    expect(ra.client.view.cells.has(255)).toBe(false);
    expect(ra.client.view.players.size).toBe(0);
  });

  it('the view of one client object is cleared at WELCOME, whatever it held before', async () => {
    const { ra } = await hysteresisPair();
    const held = [...ra.client.view.cells.keys()];
    ra.client.view.cells.set(255, { sleepers: new Map(), overflow: 3, seq: 0 });
    ra.sockets[0].ws.terminate();
    await sim.until(() => ra.events.filter((e) => e.type === 'welcome').length === 2, 'RESUME');
    await sim.step();
    expect(ra.client.view.cells.has(255)).toBe(false);
    expect(held.length).toBeGreaterThan(0);
  });
});

describe('the world pack check', () => {
  async function against(server: 'a' | 'b', client: 'a' | 'b') {
    const files = pack(server).files;
    await boot({ world: files });
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie, {
      variant: client,
      reloadTo: server,
    });
    rig.client.enter(p.ids[0]);
    await sim.until(() => rig.client.state.kind === 'world', 'the world after the reload');
    return { p, rig };
  }

  it('the server hash is the hash of the loaded pack', async () => {
    for (const variant of ['a', 'b'] as const) {
      await boot({ world: pack(variant).files });
      expect(fx.app.room.worldHash).toEqual(pack(variant).loaded.hash);
    }
  });

  it.each([
    ['a', 'b'],
    ['b', 'a'],
  ] as const)(
    'server %s, client %s: no MOVE, reload(), HELLO again (a takeover) and the world',
    async (server, client) => {
      const { rig } = await against(server, client);
      expect(rig.reloads).toBe(1);
      expect(rig.count('HELLO')).toBe(2);
      expect(rig.count('MOVE')).toBe(0);
      expect(kinds(rig.states)).toEqual(['loading', 'world']);
      // the client now runs on the pack the server has
      rig.hook = (dt) => {
        rig.client.frame(dt, WALK_NORTH);
      };
      await sim.advance(2_000);
      expect(rig.count('MOVE')).toBeGreaterThan(0);
      expect(rig.client.state.kind).toBe('world');
    },
  );

  it('the same pack: no reload', async () => {
    const files = pack('a').files;
    await boot({ world: files });
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    expect(rig.reloads).toBe(0);
    expect(rig.count('HELLO')).toBe(1);
  });

  it('a reload that brings the wrong pack again ends in outdated(world), not a loop', async () => {
    await boot({ world: pack('b').files });
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie, { variant: 'a', reloadTo: 'a' });
    rig.client.enter(p.ids[0]);
    const welcomes = () => rig.io.receivedLog.filter((m) => m.type === 'WELCOME').length;
    await sim.until(() => welcomes() === 2, 'the second WELCOME');
    await sim.settle();
    // asserted at the second WELCOME: without the guard the session is loading again, and the
    // wait for the end state would run into the test timeout instead of failing here
    expect(rig.client.state).toEqual({ kind: 'outdated', cause: 'world' });
    expect(rig.reloads).toBe(1);
    expect(rig.count('MOVE')).toBe(0);
    rig.client.backToTitle();
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'back' });
    expect(rig.timers.pending).toBe(0);
  });
});
