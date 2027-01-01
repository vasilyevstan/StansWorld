import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { encodeServerFrame, type ServerMessage } from '@stansworld/protocol';
import { Sim, pack, type Rig } from './net-kit';
import { startWs, type WsFixture } from './ws-harness';

// The real server never sends a frame the client cannot decode, so a small server of the tests
// sends the valid WELCOME and then, or instead, what the decoder must refuse.

let fx: WsFixture;
let sim: Sim;
let rogue: WebSocketServer;
let url: string;
let connections: ServerSocket[];
let script: (socket: ServerSocket) => void;
const closes: number[] = [];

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
  closes.length = 0;
  rogue = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => rogue.once('listening', resolve));
  url = `ws://127.0.0.1:${(rogue.address() as AddressInfo).port}`;
  rogue.on('connection', (socket) => {
    connections.push(socket);
    socket.on('close', (code) => closes.push(code));
    socket.once('message', () => script(socket));
  });
});
afterEach(async () => {
  sim.dispose();
  for (const socket of connections) socket.terminate();
  await new Promise<void>((resolve) => rogue.close(() => resolve()));
  await fx.stop();
});

async function waitFor(done: () => boolean, what: string): Promise<void> {
  const limit = Date.now() + 20_000;
  while (!done()) {
    if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const welcome = (): Uint8Array => encodeServerFrame([WELCOME]);

async function faulted(rig: Rig): Promise<void> {
  rig.client.enter(7);
  await waitFor(() => rig.client.state.kind === 'outdated', 'the session to end');
  expect(rig.client.state).toEqual({ kind: 'outdated', cause: 'protocol' });
  expect(rig.events.some((e) => e.type === 'fault')).toBe(true);
  await waitFor(() => closes.length > 0, 'the socket to close');
  expect(closes[0]).toBe(1002);
  // no grace, no RESUME, no retry: the session is over
  const sockets = connections.length;
  rig.timers.advanceBy(30_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(connections.length).toBe(sockets);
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
