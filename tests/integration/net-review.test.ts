import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { Sim, pack, waitTurns, type Rig } from './net-kit';
import { startWs, type WsFixture } from './ws-harness';

// Session rules the first review found unpinned or broken: the grace cutoff, a listener that moves
// the session on inside an announcement, the hidden minute across a RESUME, input from before a
// session, the local prediction at a wall, and the first UPDATE after an ENTER. Everything runs on
// virtual time; waits are bounded by steps or event-loop turns, never by a clock.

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
const RUN_EAST = { dirX: 1, dirZ: 0, run: true, jump: false };
const RUN_NORTH = { dirX: 0, dirZ: -1, run: true, jump: false };

async function inWorld(...names: string[]) {
  const p = await fx.player(...(names.length > 0 ? names : ['Ada']));
  const rig = sim.rig(p.client.cookie);
  await sim.enter(rig, p.ids[0]);
  return { p, rig };
}

const sentTypes = (rig: Rig): string[] => rig.io.sentLog.map((m) => m.type);
const sleepSentAt = (rig: Rig): number =>
  rig.io.sentAt[rig.io.sentLog.findIndex((m) => m.type === 'SLEEP')];

describe('the RESUME grace ends at 15 s, whatever order the runtime dispatches in', () => {
  it.each([false, true])(
    'attempts are exactly 1 s apart and none at or after the end (newest timer first: %s)',
    async (newestFirst) => {
      const { rig } = await inWorld();
      rig.blockConnect = true;
      rig.timers.newestFirst = newestFirst;
      rig.sockets[0].ws.terminate();
      await waitTurns(() => rig.client.state.kind === 'disconnected', 'Disconnected');
      const t = rig.timers.now;
      rig.timers.advanceBy(15_000);
      expect(rig.connectAt.slice(1)).toEqual(Array.from({ length: 15 }, (_, i) => t + i * 1_000));
      expect(rig.client.state).toEqual({ kind: 'title', cause: 'grace_over' });
      expect(rig.timers.pending).toBe(0);
    },
  );

  it('a socket whose open event is dispatched at exactly the end of the grace sends no RESUME', async () => {
    const { rig } = await inWorld();
    rig.io.holdOpen = true;
    rig.sockets[0].ws.terminate();
    await waitTurns(() => rig.client.state.kind === 'disconnected', 'Disconnected');
    const t = rig.timers.now;
    rig.timers.advanceBy(14_999);
    await waitTurns(() => rig.io.connecting === 0, 'every attempt to settle');
    expect(rig.io.heldOpens.length).toBeGreaterThan(0);
    rig.timers.setNow(t + 15_000);
    for (const open of rig.io.heldOpens) open();
    expect(rig.count('RESUME')).toBe(0);
    rig.timers.advanceBy(0);
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'grace_over' });
  });

  it.each([
    [15_000, 'title', 2],
    [14_999, 'disconnected', 3],
  ] as const)(
    'closing the pending attempt takes the clock to %i ms after the drop: %s, %i sockets',
    async (jump, kind, sockets) => {
      const { rig } = await inWorld();
      rig.io.holdOpen = true;
      rig.sockets[0].ws.terminate();
      await waitTurns(() => rig.client.state.kind === 'disconnected', 'Disconnected');
      const drop = rig.timers.now;
      expect(rig.sockets).toHaveLength(2);
      // the retry detaches this attempt; its close is what moves the clock
      rig.sockets[1].onCloseCalled = () => rig.timers.setNow(drop + jump);
      rig.timers.advanceBy(1_000);
      expect(rig.sockets).toHaveLength(sockets);
      expect(rig.client.state.kind).toBe(kind);
      if (kind === 'title') {
        expect(rig.client.state).toEqual({ kind: 'title', cause: 'grace_over' });
        expect(rig.timers.pending).toBe(0);
      }
    },
  );

  it('one clock sample serves the guard and the stamp of a RESUME', async () => {
    const { rig } = await inWorld();
    rig.io.holdOpen = true;
    rig.sockets[0].ws.terminate();
    await waitTurns(() => rig.client.state.kind === 'disconnected', 'Disconnected');
    await waitTurns(() => rig.io.heldOpens.length > 0, 'the attempt to connect');
    const drop = rig.now();
    const real = rig.now;
    let reads = 0;
    // 14,999 ms after the drop on the first read, 15,000 on every later one
    rig.now = () => {
      reads++;
      return reads === 1 ? drop + 14_999 : drop + 15_000;
    };
    rig.io.heldOpens[0]();
    rig.now = real;
    expect(reads).toBe(1);
    expect(rig.count('RESUME')).toBe(1);
  });
});

describe('a listener that moves the session on inside an announcement', () => {
  it.each([
    [15_000, 0, 'title'],
    [14_999, 2, 'disconnected'],
  ] as const)(
    'the clock reaches %i ms after the drop inside the Disconnected announcement',
    async (jump, armed, kind) => {
      const { rig } = await inWorld();
      rig.blockConnect = true;
      let dropAt = -1;
      rig.client.subscribe((event) => {
        if (event.type === 'state' && event.state.kind === 'disconnected') {
          dropAt = rig.timers.now;
          rig.timers.setNow(dropAt + jump);
        }
      });
      rig.sockets[0].ws.terminate();
      await waitTurns(() => dropAt >= 0, 'Disconnected');
      expect(rig.client.state.kind).toBe(kind);
      // at the cutoff nothing is opened or armed; one ms before it one RESUME attempt is open and
      // the grace is armed for the 1 ms that is left (and the retry)
      expect(rig.connectAt).toHaveLength(1 + (jump === 15_000 ? 0 : 1));
      expect(rig.timers.pending).toBe(armed);
      rig.timers.advanceBy(1);
      expect(rig.client.state).toEqual({ kind: 'title', cause: 'grace_over' });
      expect(rig.timers.pending).toBe(0);
      expect(rig.connectAt).toHaveLength(1 + (jump === 15_000 ? 0 : 1));
    },
  );

  it('a World listener that goes back to title: one SLEEP, no welcome, nothing armed', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    let armed = -1;
    rig.client.subscribe((event) => {
      if (event.type !== 'state' || event.state.kind !== 'world') return;
      rig.client.backToTitle();
      // the rest of the WELCOME handling has run when this microtask does
      queueMicrotask(() => {
        armed = rig.timers.pending;
      });
    });
    rig.client.enter(p.ids[0]);
    await sim.until(() => rig.client.state.kind === 'title', 'Title');
    expect(armed).toBe(0);
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'back' });
    expect(rig.count('SLEEP')).toBe(1);
    expect(rig.events.some((e) => e.type === 'welcome')).toBe(false);
    expect(rig.timers.pending).toBe(0);
  });

  it('a World listener that disposes: nothing armed, nothing sent, no welcome', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    let armed = -1;
    rig.client.subscribe((event) => {
      if (event.type !== 'state' || event.state.kind !== 'world') return;
      rig.client.dispose();
      queueMicrotask(() => {
        armed = rig.timers.pending;
      });
    });
    rig.client.enter(p.ids[0]);
    await sim.until(() => armed >= 0, 'the end of the WELCOME handling');
    expect(armed).toBe(0);
    expect(rig.events.some((e) => e.type === 'welcome')).toBe(false);
    expect(rig.io.sentLog.map((m) => m.type)).toEqual(['HELLO']);
  });

  it('a RESUME attempt that hangs is closed with 1000 when the next one opens', async () => {
    const { rig } = await inWorld();
    rig.io.holdOpen = true;
    rig.sockets[0].ws.terminate();
    await waitTurns(() => rig.client.state.kind === 'disconnected', 'Disconnected');
    expect(rig.sockets).toHaveLength(2);
    rig.timers.advanceBy(1_000);
    expect(rig.sockets).toHaveLength(3);
    expect(rig.sockets[1].closeCodes).toEqual([1000]);
    expect(rig.sockets[2].closeCodes).toEqual([]);
  });

  it('a reload() that fails after Back to title leaves Title alone', async () => {
    await boot({ world: pack('b').files });
    const p = await fx.player('Ada');
    let fail: (error: Error) => void = () => undefined;
    const rig = sim.rig(p.client.cookie, {
      variant: 'a',
      reload: () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    });
    rig.client.enter(p.ids[0]);
    await sim.until(() => rig.reloads === 1, 'the reload to be asked for');
    rig.client.backToTitle();
    fail(new Error('offline'));
    for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'back' });
    expect(rig.states.some((s) => s.kind === 'outdated')).toBe(false);
  });

  it('a reload() that rejects while it is asked for leaves no timer armed', async () => {
    await boot({ world: pack('b').files });
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie, {
      variant: 'a',
      reload: () => Promise.reject(new Error('offline')),
    });
    rig.client.enter(p.ids[0]);
    await sim.until(() => rig.client.state.kind === 'outdated', 'outdated');
    expect(rig.client.state).toEqual({ kind: 'outdated', cause: 'world' });
    expect(rig.timers.pending).toBe(0);
  });

  it('Back to title inside the Disconnected announcement: no socket, no timer, no later event', async () => {
    const { rig } = await inWorld();
    rig.client.subscribe((event) => {
      if (event.type === 'state' && event.state.kind === 'disconnected') rig.client.backToTitle();
    });
    rig.sockets[0].ws.terminate();
    await waitTurns(() => rig.client.state.kind === 'title', 'Title');
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'back' });
    expect(rig.connectAt).toHaveLength(1);
    expect(rig.timers.pending).toBe(0);
    const seen = rig.events.length;
    rig.timers.advanceBy(30_000);
    expect(rig.events).toHaveLength(seen);
  });

  it('Back to title inside the Loading announcement: no timer, no connect_failed later', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    rig.client.subscribe((event) => {
      if (event.type === 'state' && event.state.kind === 'loading') rig.client.backToTitle();
    });
    rig.client.enter(p.ids[0]);
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'back' });
    expect(rig.timers.pending).toBe(0);
    rig.timers.advanceBy(30_000);
    expect(rig.states).toEqual([{ kind: 'loading' }, { kind: 'title', cause: 'back' }]);
  });
});

describe('closing while the old socket of a world-pack mismatch is still closing', () => {
  it.each(['backToTitle', 'dispose'] as const)('%s: reload() is never called', async (how) => {
    await boot({ world: pack('a').files });
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie, { variant: 'b', reloadTo: 'a' });
    rig.client.enter(p.ids[0]);
    const socket = rig.sockets[0];
    let done = false;
    socket.onCloseCalled = () => {
      if (done) return;
      done = true;
      if (how === 'dispose') rig.client.dispose();
      else rig.client.backToTitle();
    };
    await sim.until(() => done, 'the mismatch to close the socket');
    await waitTurns(() => socket.ws.readyState === WebSocket.CLOSED, 'the socket to close');
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(done).toBe(true);
    expect(rig.reloads).toBe(0);
    expect(rig.count('MOVE')).toBe(0);
    expect(rig.connectAt).toHaveLength(1);
  });
});

describe('the hidden minute runs on one clock across a RESUME', () => {
  it('hidden, dropped and resumed at 55.1 s: SLEEP goes out at 60 s of hidden time in total', async () => {
    const { rig } = await inWorld();
    const t0 = rig.timers.now;
    rig.visibility.set(true);
    await sim.advance(55_100);
    expect(rig.count('SLEEP')).toBe(0);
    rig.sockets[0].ws.terminate();
    await sim.until(() => rig.count('RESUME') === 1 && rig.client.state.kind === 'world', 'RESUME');
    await sim.until(() => rig.client.state.kind === 'asleep', 'Asleep', 100);
    expect(sleepSentAt(rig)).toBe(t0 + 60_000);
  });

  it('hidden while Disconnected: the minute started there', async () => {
    const { rig } = await inWorld();
    rig.blockConnect = true;
    rig.sockets[0].ws.terminate();
    await sim.until(() => rig.client.state.kind === 'disconnected', 'Disconnected');
    const t0 = rig.timers.now;
    rig.visibility.set(true);
    await sim.advance(8_000);
    rig.blockConnect = false;
    await sim.until(() => rig.count('RESUME') === 1 && rig.client.state.kind === 'world', 'RESUME');
    await sim.until(() => rig.client.state.kind === 'asleep', 'Asleep', 600);
    expect(sleepSentAt(rig)).toBe(t0 + 60_000);
  });

  it('hidden for more than a minute by the time the RESUME is answered: SLEEP at once', async () => {
    const { rig } = await inWorld();
    rig.visibility.set(true);
    await sim.advance(50_000);
    rig.blockConnect = true;
    rig.sockets[0].ws.terminate();
    await sim.until(() => rig.client.state.kind === 'disconnected', 'Disconnected');
    await sim.advance(11_000);
    expect(rig.count('SLEEP')).toBe(0);
    rig.blockConnect = false;
    await sim.until(() => rig.count('RESUME') === 1 && rig.client.state.kind === 'world', 'RESUME');
    await sim.until(() => rig.client.state.kind === 'asleep', 'Asleep', 10);
  });
});

describe('input from before a session does not count as activity in it', () => {
  it('a key on the title screen 40 s before joining: the first interval is a HEARTBEAT', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    rig.activity.note('key');
    await sim.advance(40_000);
    await sim.enter(rig, p.ids[0]);
    await sim.advance(20_000);
    expect(sentTypes(rig).slice(0, 2)).toEqual(['HELLO', 'HEARTBEAT']);
  });

  it('a key during the first interval makes it an ACTIVE', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    rig.activity.note('key');
    await sim.advance(40_000);
    await sim.enter(rig, p.ids[0]);
    await sim.advance(5_000);
    rig.activity.note('key');
    await sim.advance(16_000);
    expect(sentTypes(rig).slice(0, 2)).toEqual(['HELLO', 'ACTIVE']);
  });
});

describe('a long frame does not tunnel through the wall', () => {
  it('one 1.5 s run past the wall corner is never corrected (the chord from the last MOVE is walkable)', async () => {
    const p = await fx.player('Ada');
    const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
    try {
      db.exec(`UPDATE characters SET x = 199.5, z = 101.125 WHERE id = ${p.ids[0]}`);
    } finally {
      db.close();
    }
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    expect(rig.client.player.x).toBeCloseTo(199.5, 1);
    expect(rig.client.player.z).toBeCloseTo(101.125, 1);
    const rad = (350 * Math.PI) / 180;
    rig.client.frame(1_500, { dirX: Math.cos(rad), dirZ: Math.sin(rad), run: true, jump: false });
    rig.hook = (dt) => {
      rig.client.frame(dt, STILL);
    };
    await sim.advance(3_000, 50);
    expect(rig.count('MOVE')).toBeGreaterThan(0);
    expect(rig.events.filter((e) => e.type === 'correct')).toEqual([]);
    expect(rig.client.state.kind).toBe('world');
  });

  it('an honest walk around the wall corner is not stalled by a stale anchor', async () => {
    const p = await fx.player('Ada');
    const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
    try {
      db.exec(`UPDATE characters SET x = 198, z = 103 WHERE id = ${p.ids[0]}`);
    } finally {
      db.close();
    }
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    rig.hook = (dt) => {
      const north = rig.client.player.z > 98.5 && rig.client.player.x < 199;
      rig.client.frame(dt, north ? RUN_NORTH : RUN_EAST);
    };
    await sim.until(() => rig.client.player.x > 206, 'the far side of the corner', 400);
    expect(rig.events.filter((e) => e.type === 'correct')).toEqual([]);
    expect(rig.client.player.z).toBeLessThan(100);
  });

  it('1.5 s of running at the wall stops at it, and the server never corrects', async () => {
    const { rig } = await inWorld();
    rig.hook = (dt) => {
      rig.client.frame(dt, RUN_EAST);
    };
    await sim.until(() => rig.client.player.x > 197.2, 'the wall', 400);
    rig.hook = undefined;
    rig.client.frame(1_500, RUN_EAST);
    expect(rig.client.player.x).toBeLessThan(200);
    rig.hook = (dt) => {
      rig.client.frame(dt, STILL);
    };
    await sim.advance(3_000, 50);
    expect(rig.events.filter((e) => e.type === 'correct')).toEqual([]);
    expect(rig.client.player.x).toBeLessThan(200);
    expect(rig.client.state.kind).toBe('world');
  });
});

describe('the first UPDATE of an ENTER', () => {
  it('replaces the provisional ENTER snapshot even when the ENTER was stamped later', async () => {
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const watcher = sim.rig(a.client.cookie, { delay: () => 150 });
    const runner = sim.rig(b.client.cookie);
    await sim.enter(watcher, a.ids[0]);
    await sim.enter(runner, b.ids[0]);
    runner.hook = (dt) => {
      runner.client.frame(dt, RUN_NORTH);
    };
    await sim.until(() => watcher.client.view.players.size === 1, 'ENTER on the watcher');
    await sim.until(
      () => watcher.io.receivedLog.some((m) => m.type === 'UPDATE'),
      'an UPDATE on the watcher',
    );
    const firstUpdate = watcher.io.receivedLog.find((m) => m.type === 'UPDATE');
    if (firstUpdate?.type !== 'UPDATE') throw new Error('no UPDATE');
    const x = firstUpdate.movers[0].x / 64;
    const z = firstUpdate.movers[0].z / 64;
    const track = [...watcher.client.view.players.values()][0].snapshots;
    expect(track.some((s) => s.x === x && s.z === z)).toBe(true);
  });
});

describe('what is in the view after a RESUME', () => {
  it('exactly the rebuilt cells and the peer in range, none of the stale ones', async () => {
    const a = await fx.player('Ada');
    const b = await fx.player('Bea');
    const ra = sim.rig(a.client.cookie);
    const rb = sim.rig(b.client.cookie);
    await sim.enter(ra, a.ids[0]);
    await sim.enter(rb, b.ids[0]);
    await sim.until(() => ra.client.view.players.size === 1, 'ENTER on A');
    const keys = [...ra.client.view.cells.keys()].sort((p, q) => p - q);
    expect(keys.length).toBeGreaterThan(0);
    ra.client.view.cells.set(255, { sleepers: new Map(), overflow: 0, seq: 0 });
    ra.client.view.players.set(99, {
      slot: 99,
      id: 424242,
      revision: 1,
      snapshots: [{ t: 0, x: 1, z: 1, heading: 0, state: 0 }],
      drawn: undefined,
    });
    ra.sockets[0].ws.terminate();
    await sim.until(() => ra.events.filter((e) => e.type === 'welcome').length === 2, 'RESUME');
    await sim.until(() => ra.client.view.players.size === 1, 'the peer replayed');
    await sim.step();
    expect([...ra.client.view.cells.keys()].sort((p, q) => p - q)).toEqual(keys);
    expect([...ra.client.view.players.values()].map((p) => p.id)).not.toContain(424242);
    expect(ra.client.view.players.size).toBe(1);
  });
});

describe('nothing is drawn or sent while the world pack is being replaced', () => {
  it('frame() returns nothing and no MOVE goes out from the mismatch to the second WELCOME', async () => {
    await boot({ world: pack('a').files });
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie, { variant: 'b', reloadTo: 'a' });
    rig.client.enter(p.ids[0]);
    const poses: unknown[] = [];
    rig.sockets[0].onCloseCalled = () => {
      poses.push(rig.client.frame(16, RUN_EAST));
    };
    await sim.until(() => {
      if (rig.client.state.kind !== 'world') poses.push(rig.client.frame(16, RUN_EAST));
      return rig.client.state.kind === 'world' && rig.reloads === 1;
    }, 'the world after the reload');
    expect(poses.length).toBeGreaterThan(0);
    expect(poses.every((pose) => pose === undefined)).toBe(true);
    expect(rig.count('MOVE')).toBe(0);
  });
});

describe('profiles over the real server', () => {
  it('asks once for exactly the sleepers and the awake peer in view, and caches every answer', async () => {
    const a = await fx.player('Ada', 'Bea', 'Cy');
    const b = await fx.player('Dee');
    const ra = sim.rig(a.client.cookie);
    const rb = sim.rig(b.client.cookie);
    await sim.enter(ra, a.ids[0]);
    await sim.enter(rb, b.ids[0]);
    ra.hook = (dt) => {
      ra.client.frame(dt, STILL);
    };
    const wanted = [a.ids[1], a.ids[2], b.ids[0]];
    await sim.until(
      () => wanted.every((id) => ra.client.view.profiles.get(id) !== undefined),
      'every profile cached',
      100,
    );
    const asked = ra.io.sentLog.flatMap((m) => (m.type === 'PROFILE_REQ' ? m.ids : []));
    expect([...asked].sort((p, q) => p - q)).toEqual([...wanted].sort((p, q) => p - q));
  });
});
