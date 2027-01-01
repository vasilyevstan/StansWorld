import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import {
  ByeReason,
  decodeClientFrame,
  encodeServerFrame,
  type ServerMessage,
} from '@stansworld/protocol';
import type { NetEvent, NetState } from '../../apps/web/src/net/session';
import { Sim, pack, type Rig } from './net-kit';
import { startWs, type WsFixture } from './ws-harness';

// Every place the client announces a state or an event, times every thing a listener may do inside
// that announcement. After the listener acted, the session must be exactly as if the action had
// come from outside: no timer armed for a session that is gone, no socket opened, no later event
// after a dispose, at most one SLEEP, at most one reload, and no listener error.

let fx: WsFixture;
let sim: Sim;
let rogue: WebSocketServer;
let url: string;
let connections: ServerSocket[];
let script: (socket: ServerSocket) => void;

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
  rogue = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => rogue.once('listening', resolve));
  url = `ws://127.0.0.1:${(rogue.address() as AddressInfo).port}`;
  rogue.on('connection', (socket) => {
    connections.push(socket);
    let first = true;
    socket.on('message', (data: Buffer) => {
      const bytes = Uint8Array.from(data);
      if (first) {
        first = false;
        script(socket);
        return;
      }
      const sent = decodeClientFrame(bytes);
      if (sent.some((m) => m.type === 'SLEEP')) {
        socket.send(encodeServerFrame([{ type: 'BYE', reason: ByeReason.asleep }]));
      }
    });
  });
});
afterEach(async () => {
  sim.dispose();
  for (const socket of connections) socket.terminate();
  await new Promise<void>((resolve) => rogue.close(() => resolve()));
  await fx.stop();
});

const turns = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

const bye = (reason: number): Uint8Array => encodeServerFrame([{ type: 'BYE', reason }]);
const welcome = (): Uint8Array => encodeServerFrame([WELCOME]);

interface Site {
  name: string;
  // What the rogue server does after the first frame of a connection.
  serve: (socket: ServerSocket) => void;
  // The announcement the listener acts in.
  at: (event: NetEvent) => boolean;
  // Whether the site comes after a world was entered (a later socket may then be a RESUME).
  jumpable?: boolean;
  // The announcement comes after the session armed its timers, which a Back waits for BYE to end.
  live?: boolean;
}

const state =
  (pred: (s: NetState) => boolean) =>
  (e: NetEvent): boolean =>
    e.type === 'state' && pred(e.state);

const sites: Site[] = [
  { name: 'Loading', serve: () => undefined, at: state((s) => s.kind === 'loading') },
  {
    name: 'World (state)',
    serve: (s) => s.send(welcome()),
    at: state((s) => s.kind === 'world'),
  },
  {
    name: 'World (welcome event)',
    serve: (s) => s.send(welcome()),
    at: (e) => e.type === 'welcome',
    live: true,
  },
  ...(
    [
      ['asleep', ByeReason.asleep],
      ['busy', ByeReason.busy],
      ['full', ByeReason.full],
      ['restart', ByeReason.restart],
      ['version', ByeReason.version],
      ['unavailable', ByeReason.unavailable],
      ['kicked', ByeReason.kicked],
    ] as const
  ).map(([name, reason]): Site => ({
    name: `BYE(${name})`,
    serve: (s) => s.send(bye(reason)),
    at: state((st) => st.kind !== 'loading' && !(st.kind === 'title' && st.cause === 'start')),
  })),
  {
    name: 'outdated(version) by the tick rate',
    serve: (s) => s.send(encodeServerFrame([{ ...WELCOME, tickRate: 20 }])),
    at: state((s) => s.kind === 'outdated'),
  },
  {
    name: 'outdated(protocol) state',
    serve: (s) => s.send(Uint8Array.from([0x7f])),
    at: state((s) => s.kind === 'outdated'),
  },
  {
    name: 'outdated(protocol) fault event',
    serve: (s) => s.send(Uint8Array.from([0x7f])),
    at: (e) => e.type === 'fault',
  },
  {
    name: 'Disconnected',
    serve: (s) => {
      s.send(welcome());
      setImmediate(() => s.terminate());
    },
    at: state((s) => s.kind === 'disconnected'),
    jumpable: true,
  },
  {
    name: 'correct event',
    serve: (s) => {
      s.send(welcome());
      setImmediate(() =>
        s.send(encodeServerFrame([{ type: 'CORRECT', x: 6_400, z: 19_200, heading: 0 }])),
      );
    },
    at: (e) => e.type === 'correct',
    live: true,
  },
  {
    name: 'reject event',
    serve: (s) => {
      s.send(welcome());
      setImmediate(() => s.send(encodeServerFrame([{ type: 'REJECT', reason: 1 }])));
    },
    at: (e) => e.type === 'reject',
    live: true,
  },
];

type Action = 'back' | 'dispose' | 'enter' | 'jump';

function act(rig: Rig, action: Action): void {
  if (action === 'back') rig.client.backToTitle();
  else if (action === 'dispose') rig.client.dispose();
  else if (action === 'enter') rig.client.enter(8);
  else rig.timers.setNow(rig.timers.now + 15_000);
}

const cells = sites.flatMap((site) =>
  // enter() does nothing while Disconnected, so it is no action there
  (site.jumpable ? ['back', 'dispose', 'jump'] : (['back', 'dispose', 'enter'] as const)).map(
    (action) => [site.name, action as Action, site] as const,
  ),
);

describe('a listener that acts inside every announcement', () => {
  it.each(cells)('%s / %s', async (_name, action, site) => {
    script = site.serve;
    const rig = sim.rig('', { url });
    let acted = false;
    let eventsAtAction = -1;
    let connectsAtAction = -1;
    let pendingAfter = -1;
    rig.client.subscribe((event) => {
      if (acted || !site.at(event)) return;
      acted = true;
      eventsAtAction = rig.events.length;
      connectsAtAction = rig.connectAt.length;
      act(rig, action);
      // whatever the announcement's caller arms after the listener returns is seen here
      queueMicrotask(() => {
        pendingAfter = rig.timers.pending;
      });
    });
    rig.client.enter(7);
    await turns(40);
    expect(acted).toBe(true);
    if (action !== 'enter' && !(site.live && action === 'back')) expect(pendingAfter).toBe(0);
    // let every pending timer that could still fire do so
    await turns(10);
    rig.timers.advanceBy(60_000);
    await turns(40);
    expect(rig.client.listenerErrors).toEqual([]);
    expect(rig.reloads).toBe(0);
    expect(rig.count('SLEEP')).toBeLessThanOrEqual(1);

    if (action === 'dispose') {
      expect(rig.events.slice(eventsAtAction + 1)).toEqual([]);
      expect(rig.timers.pending).toBe(0);
      expect(rig.connectAt.length).toBe(connectsAtAction);
      expect(rig.count('RESUME')).toBe(0);
    } else if (action === 'back') {
      expect(rig.client.state.kind).toBe('title');
      expect(rig.timers.pending).toBe(0);
      expect(rig.events.slice(eventsAtAction + 1).some((e) => e.type === 'welcome')).toBe(false);
    } else if (action === 'jump') {
      expect(rig.client.state).toEqual({ kind: 'title', cause: 'grace_over' });
      expect(rig.timers.pending).toBe(0);
      expect(rig.count('RESUME')).toBe(0);
      expect(rig.connectAt.length).toBe(connectsAtAction);
    } else {
      // enter() where it is valid opens at most one more socket; it never leaves a stray timer
      // for a session that has ended.
      expect(rig.connectAt.length).toBeLessThanOrEqual(connectsAtAction + 1);
    }
  });
});
