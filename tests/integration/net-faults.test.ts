import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import {
  cellIndex,
  decodeClientFrame,
  encodeServerFrame,
  quantise,
  type ServerMessage,
} from '@stansworld/protocol';
import { Sim, pack, waitTurns, type Rig } from './net-kit';
import { startWs, type WsFixture } from './ws-harness';

// The real server never sends a frame the client cannot decode, so a small server of the tests
// sends the valid WELCOME and then, or instead, what the decoder must refuse.

let fx: WsFixture;
let sim: Sim;
let rogue: WebSocketServer;
let url: string;
let connections: ServerSocket[];
let script: (socket: ServerSocket) => void;
let closes: number[];

const WELCOME: ServerMessage = {
  type: 'WELCOME',
  version: 1,
  slot: 0,
  epoch: 1,
  serverTime: 1_000_000,
  seed: 5,
  worldHash: pack('a').loaded.hash,
  spawnX: 6_400,
  spawnZ: 19_200,
  spawnHeading: 0,
  tickRate: 10,
};

beforeEach(async () => {
  fx = await startWs();
  sim = new Sim(fx);
  connections = [];
  const seen: number[] = [];
  closes = seen;
  rogue = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => rogue.once('listening', resolve));
  url = `ws://127.0.0.1:${(rogue.address() as AddressInfo).port}`;
  rogue.on('connection', (socket) => {
    connections.push(socket);
    socket.on('close', (code) => seen.push(code));
    socket.once('message', () => script(socket));
  });
});
afterEach(async () => {
  sim.dispose();
  for (const socket of connections) socket.terminate();
  await new Promise<void>((resolve) => rogue.close(() => resolve()));
  await fx.stop();
});

const waitFor = waitTurns;

const welcome = (): Uint8Array => encodeServerFrame([WELCOME]);

async function faulted(rig: Rig): Promise<void> {
  rig.client.enter(7);
  await waitFor(() => rig.client.state.kind === 'outdated', 'the session to end');
  expect(rig.client.state).toEqual({ kind: 'outdated', cause: 'protocol' });
  expect(rig.events.some((e) => e.type === 'fault')).toBe(true);
  await waitFor(() => closes.length > 0, 'the socket to close');
  // a close code a browser accepts (4000-range): 1002 would throw in WebSocket.close()
  expect(closes[0]).toBe(4002);
  // no grace, no RESUME, no retry: the session is over
  rig.timers.advanceBy(30_000);
  expect(rig.connectAt.length).toBe(1);
  expect(rig.count('RESUME')).toBe(0);
  expect(rig.client.listenerErrors).toEqual([]);
}

describe('strict decoding', () => {
  const bad: [string, () => Uint8Array | string][] = [
    ['an empty frame', () => new Uint8Array(0)],
    ['an unknown opcode', () => Uint8Array.from([0x7f])],
    ['the reserved opcode 0', () => Uint8Array.from([0])],
    ['a client opcode the server never sends', () => Uint8Array.from([200, 1, 2])],
    ['a truncated message', () => welcome().slice(0, 9)],
    [
      'bytes after a message',
      () => Uint8Array.from([...encodeServerFrame([{ type: 'BYE', reason: 1 }]), 9, 9]),
    ],
    ['a BYE with a reason nobody defined', () => Uint8Array.from([13, 0x77])],
    ['a text frame', () => 'not binary'],
  ];

  it.each(bad)('after WELCOME, %s ends the session as outdated(protocol)', async (_name, frame) => {
    script = (socket) => {
      socket.send(welcome());
      setImmediate(() => socket.send(frame()));
    };
    const rig = sim.rig('', { url });
    await faulted(rig);
    expect(rig.events.filter((e) => e.type === 'welcome')).toHaveLength(1);
  });

  it.each(bad)(
    'before WELCOME, %s ends the session as outdated(protocol)',
    async (_name, frame) => {
      script = (socket) => socket.send(frame());
      const rig = sim.rig('', { url });
      await faulted(rig);
      expect(rig.events.filter((e) => e.type === 'welcome')).toHaveLength(0);
    },
  );

  it('a world message before WELCOME is a fault too', async () => {
    script = (socket) => socket.send(encodeServerFrame([{ type: 'CELL_DROP', cell: 3 }]));
    await faulted(sim.rig('', { url }));
  });

  it('a second WELCOME in a running session is a fault', async () => {
    script = (socket) => socket.send(encodeServerFrame([WELCOME, WELCOME]));
    const rig = sim.rig('', { url });
    await faulted(rig);
    expect(rig.events.filter((e) => e.type === 'welcome')).toHaveLength(1);
  });

  it('a frame that decodes but carries a listener that throws does not break the client', async () => {
    script = (socket) => socket.send(welcome());
    const rig = sim.rig('', { url });
    rig.client.subscribe(() => {
      throw new Error('a broken listener');
    });
    rig.client.enter(7);
    await waitFor(() => rig.client.state.kind === 'world', 'the world');
    expect(rig.client.listenerErrors.length).toBeGreaterThan(0);
  });
});

describe('a socket that fails while awake', () => {
  it('an error or close of a running session starts the grace path (RESUME), never a throw', async () => {
    const p = await fx.player('Ada');
    const rig = sim.rig(p.client.cookie);
    await sim.enter(rig, p.ids[0]);
    rig.sockets[0].ws.terminate();
    await sim.until(() => rig.client.state.kind === 'world' && rig.count('RESUME') === 1, 'RESUME');
    expect(rig.states.map((s) => s.kind)).toContain('disconnected');
  });
});

describe('CORRECT from a server that moves the client far', () => {
  it('sets the local position and heading at once and answers with a MOVE for them', async () => {
    script = (socket) =>
      socket.send(
        encodeServerFrame([WELCOME, { type: 'CORRECT', x: 7_000, z: 19_500, heading: 77 }]),
      );
    const rig = sim.rig('', { url });
    rig.client.enter(7);
    await waitFor(() => rig.events.some((e) => e.type === 'correct'), 'the correction');
    expect(rig.client.player.x).toBeCloseTo(7_000 / 64, 5);
    expect(rig.client.player.z).toBeCloseTo(19_500 / 64, 5);
    expect(rig.client.player.heading).toBe(77);
    await waitFor(() => rig.count('MOVE') === 1, 'the MOVE');
    expect(rig.io.sentLog.find((m) => m.type === 'MOVE')).toMatchObject({
      x: 7_000,
      z: 19_500,
      heading: 77,
    });
  });
});

// ---- the session rules a scripted server can pin exactly

const STILL = { dirX: 0, dirZ: 0, run: false, jump: false };
const RUN_X = { dirX: 1, dirZ: 0, run: true, jump: false };
const SPAWN_CELL = cellIndex(6_400, 19_200);
const sleeperAt = (id: number, metresX: number, revision = 1) => ({
  id,
  x: quantise(metresX),
  z: 19_200,
  heading: 0,
  revision,
});
const cellOf = (sleepers: ReturnType<typeof sleeperAt>[]): ServerMessage => ({
  type: 'CELL',
  cell: SPAWN_CELL,
  overflow: 0,
  sleepers,
});
const push = (...messages: ServerMessage[]): void => {
  connections[connections.length - 1].send(encodeServerFrame(messages));
};
const requests = (rig: Rig) => rig.io.sentLog.filter((m) => m.type === 'PROFILE_REQ');
const welcomes = (rig: Rig) => rig.events.filter((e) => e.type === 'welcome').length;

async function joined(rig: Rig): Promise<void> {
  rig.client.enter(7);
  await waitFor(() => rig.client.state.kind === 'world', 'the world');
}

describe('close codes a browser accepts', () => {
  it('a connect that never gets an answer ends in Title after 10 s and the socket is closed with 4008', async () => {
    script = () => undefined;
    const rig = sim.rig('', { url });
    rig.client.enter(7);
    await waitFor(() => rig.count('HELLO') === 1, 'HELLO');
    rig.timers.advanceBy(10_000);
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'connect_failed' });
    await waitFor(() => closes.length > 0, 'the socket to close');
    expect(closes[0]).toBe(4008);
  });
});

describe('Back to title from an overlay that ended the session', () => {
  it('outdated(protocol): back to title', async () => {
    script = (socket) => socket.send(Uint8Array.from([0x7f]));
    const rig = sim.rig('', { url });
    await faulted(rig);
    rig.client.backToTitle();
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'back' });
  });

  it('a BYE(version) is outdated(version), and back to title leaves it', async () => {
    script = (socket) => socket.send(encodeServerFrame([{ type: 'BYE', reason: 4 }]));
    const rig = sim.rig('', { url });
    rig.client.enter(7);
    await waitFor(() => rig.client.state.kind === 'outdated', 'outdated');
    expect(rig.client.state).toEqual({ kind: 'outdated', cause: 'version' });
    rig.client.backToTitle();
    expect(rig.client.state).toEqual({ kind: 'title', cause: 'back' });
  });

  it('a WELCOME with another tick rate is outdated(version)', async () => {
    script = (socket) =>
      socket.send(encodeServerFrame([{ ...WELCOME, tickRate: 20 } as ServerMessage]));
    const rig = sim.rig('', { url });
    rig.client.enter(7);
    await waitFor(() => rig.client.state.kind === 'outdated', 'outdated');
    expect(rig.client.state).toEqual({ kind: 'outdated', cause: 'version' });
    expect(rig.events.some((e) => e.type === 'welcome')).toBe(false);
  });
});

describe('nothing is sent or drawn before a session is running', () => {
  it('while Loading, frame() returns nothing and only the HELLO goes out', async () => {
    script = () => undefined;
    const rig = sim.rig('', { url });
    rig.client.enter(7);
    await waitFor(() => rig.count('HELLO') === 1, 'HELLO');
    expect(rig.client.frame(1_000, RUN_X)).toBeUndefined();
    expect(rig.io.sentLog.map((m) => m.type)).toEqual(['HELLO']);
  });

  it.each(['hidden', 'title'] as const)(
    'after SLEEP was requested (%s), frame() returns nothing and no MOVE goes out',
    async (why) => {
      script = (socket) => socket.send(welcome());
      const rig = sim.rig('', { url });
      await joined(rig);
      expect(rig.client.frame(1_000, RUN_X)).toBeDefined();
      expect(rig.count('MOVE')).toBe(1);
      if (why === 'hidden') {
        rig.visibility.set(true);
        rig.timers.advanceBy(60_000);
      } else {
        rig.client.backToTitle();
      }
      expect(rig.count('SLEEP')).toBe(1);
      expect(rig.client.frame(1_000, RUN_X)).toBeUndefined();
      expect(rig.count('MOVE')).toBe(1);
    },
  );
});

describe('the clock and the draw delay over the wire', () => {
  it('a PONG with a better round trip moves the estimate to its server time', async () => {
    script = (socket) => {
      socket.on('message', (data: Buffer) => {
        for (const m of decodeClientFrame(new Uint8Array(data))) {
          if (m.type === 'PING')
            socket.send(encodeServerFrame([{ type: 'PONG', t: m.t, serverTime: 5_000_000 }]));
        }
      });
    };
    const rig = sim.rig('', { url });
    rig.client.enter(7);
    await waitFor(() => rig.count('HELLO') === 1, 'HELLO');
    rig.timers.advanceBy(200);
    push(WELCOME);
    await waitFor(() => rig.client.state.kind === 'world', 'the world');
    expect(rig.client.clockSync.rttMs).toBe(200);
    rig.timers.advanceBy(60_000);
    await waitFor(() => rig.client.clockSync.rttMs === 0, 'the PONG');
    expect(rig.client.clockSync.serverNow(rig.now())).toBe(5_000_000);
  });

  it('a steady 5 m/s runner is drawn 120 ms behind the newest UPDATE', async () => {
    script = (socket) => socket.send(welcome());
    const rig = sim.rig('', { url });
    await joined(rig);
    push({
      type: 'ENTER',
      slot: 1,
      id: 9,
      x: quantise(100),
      z: quantise(300),
      heading: 0,
      state: 2,
      revision: 1,
    });
    await waitFor(() => rig.client.view.players.size === 1, 'ENTER');
    const track = () => rig.client.view.players.get(1)?.snapshots ?? [];
    for (let k = 1; k <= 10; k++) {
      rig.timers.advanceBy(100);
      push({
        type: 'UPDATE',
        tick: (10_000 + k) % 256,
        movers: [{ slot: 1, x: quantise(100 + 0.5 * k), z: quantise(300), heading: 0, state: 2 }],
      });
      // the first UPDATE replaces the provisional ENTER snapshot
      await waitFor(() => track().length === k, 'the UPDATE');
    }
    // the newest sample is at server time 1_001_000 (x 105); the draw is at 1_000_880
    const [drawn] = rig.client.remotePoses(0);
    expect(drawn.pose.x).toBeCloseTo(104.4, 1);
  });
});

describe('PROFILE_REQ over the wire', () => {
  it('awake players are asked for up to 192 m and not beyond, with the nearest sleeper', async () => {
    script = (socket) => socket.send(encodeServerFrame([WELCOME, cellOf([sleeperAt(2, 101)])]));
    const rig = sim.rig('', { url });
    await joined(rig);
    const enter = (slot: number, id: number, x: number) =>
      ({
        type: 'ENTER',
        slot,
        id,
        x,
        z: 19_200,
        heading: 0,
        state: 0,
        revision: 1,
      }) as const;
    // the local player stands at x 6,400; 192 m is 12,288 steps
    push(enter(1, 3, 6_400 + 12_288), enter(2, 4, 6_400 + 12_289));
    await waitFor(
      () => rig.client.view.players.size === 2 && rig.client.view.sleepers().length === 1,
      'the peers and the sleeper',
    );
    rig.client.frame(16, STILL);
    const asked = requests(rig).flatMap((m) => (m.type === 'PROFILE_REQ' ? m.ids : []));
    expect(asked.sort((a, b) => a - b)).toEqual([2, 3]);
  });

  it('asks only for the 40 nearest of 45 sleepers, in one request', async () => {
    script = (socket) => {
      const sleepers = Array.from({ length: 45 }, (_, i) => sleeperAt(i + 1, 100 + 0.5 * i));
      socket.send(encodeServerFrame([WELCOME, cellOf(sleepers)]));
    };
    const rig = sim.rig('', { url });
    await joined(rig);
    await waitFor(() => rig.client.view.sleepers().length === 45, 'the cell');
    rig.client.frame(16, STILL);
    const asked = requests(rig).flatMap((m) => (m.type === 'PROFILE_REQ' ? m.ids : []));
    expect(requests(rig)).toHaveLength(1);
    expect(asked.sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it('WELCOME forgets what was in flight: the same id is asked again at once after a RESUME', async () => {
    script = (socket) => socket.send(encodeServerFrame([WELCOME, cellOf([sleeperAt(9, 101)])]));
    const rig = sim.rig('', { url });
    await joined(rig);
    await waitFor(() => rig.client.view.sleepers().length === 1, 'the cell');
    rig.client.frame(16, STILL);
    expect(requests(rig)).toHaveLength(1);
    connections[0].terminate();
    await waitFor(() => welcomes(rig) === 2, 'the RESUME');
    await waitFor(() => rig.client.view.sleepers().length === 1, 'the resent cell');
    rig.timers.advanceBy(100);
    rig.client.frame(16, STILL);
    expect(rig.count('RESUME')).toBe(1);
    expect(requests(rig)).toHaveLength(2);
  });

  it('a PROFILE reply releases the id: a newer revision is asked for at once', async () => {
    script = (socket) => socket.send(encodeServerFrame([WELCOME, cellOf([sleeperAt(9, 101)])]));
    const rig = sim.rig('', { url });
    await joined(rig);
    await waitFor(() => rig.client.view.sleepers().length === 1, 'the cell');
    rig.client.frame(16, STILL);
    expect(requests(rig)).toHaveLength(1);
    push(
      { type: 'PROFILE', id: 9, revision: 1, name: 'Ada', appearance: new Uint8Array(24) },
      cellOf([sleeperAt(9, 101, 2)]),
    );
    await waitFor(() => rig.client.view.sleepers()[0]?.revision === 2, 'the newer revision');
    rig.timers.advanceBy(100);
    rig.client.frame(16, STILL);
    expect(requests(rig)).toHaveLength(2);
    expect(requests(rig)[1]).toMatchObject({ ids: [9] });
  });
});

describe('a listener that moves the session on inside an announcement', () => {
  it('disposing in the world announcement leaves no timer armed and no welcome event', async () => {
    script = (socket) => socket.send(welcome());
    const rig = sim.rig('', { url });
    rig.client.subscribe((event) => {
      if (event.type === 'state' && event.state.kind === 'world') rig.client.dispose();
    });
    rig.client.enter(7);
    await waitFor(() => rig.states.some((s) => s.kind === 'world'), 'the world');
    expect(rig.timers.pending).toBe(0);
    expect(rig.events.some((e) => e.type === 'welcome')).toBe(false);
  });
});

describe('a listener that moves the session on inside the Loading announcement of a mismatch', () => {
  // The mismatch announces Loading only when the session was not already loading: here a RESUME
  // (state Disconnected) is answered by a WELCOME of another world pack.
  it.each(['backToTitle', 'dispose'] as const)(
    '%s: no timer, no reload, no second HELLO, the old socket closed once with 1000',
    async (how) => {
      let welcomes = 0;
      script = (socket) => {
        const mismatched = ++welcomes > 1;
        const hash = mismatched ? pack('b').loaded.hash : WELCOME.worldHash;
        socket.send(encodeServerFrame([{ ...WELCOME, worldHash: hash }]));
      };
      const rig = sim.rig('', { url });
      let loadings = 0;
      let acted = false;
      rig.client.subscribe((event) => {
        if (event.type !== 'state' || event.state.kind !== 'loading') return;
        if (++loadings < 2) return;
        acted = true;
        if (how === 'dispose') rig.client.dispose();
        else rig.client.backToTitle();
      });
      rig.client.enter(7);
      await waitFor(() => rig.client.state.kind === 'world', 'the world');
      connections[0].terminate();
      await waitFor(() => acted, 'the mismatched WELCOME of the RESUME');
      const socket = rig.sockets[1];
      expect(rig.timers.pending).toBe(0);
      expect(socket.closeCodes).toEqual([1000]);
      rig.timers.advanceBy(30_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(rig.reloads).toBe(0);
      expect(rig.timers.pending).toBe(0);
      expect(rig.count('RESUME')).toBe(1);
      expect(rig.connectAt).toHaveLength(2);
      if (how === 'backToTitle') {
        expect(rig.client.state).toEqual({ kind: 'title', cause: 'back' });
      }
    },
  );
});
