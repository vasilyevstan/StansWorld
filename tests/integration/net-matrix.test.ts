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
import { LOADING_TIMEOUT_MS } from '../../apps/web/src/net/constants';
import { Sim, pack, waitTurns, type Rig, type RigOptions } from './net-kit';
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
// What the rogue server does with a SLEEP (default: BYE(asleep)).
let onSleep: ((socket: ServerSocket) => void) | undefined;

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
  onSleep = undefined;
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
        if (onSleep) onSleep(socket);
        else socket.send(encodeServerFrame([{ type: 'BYE', reason: ByeReason.asleep }]));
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

type Action = 'back' | 'dispose' | 'enter' | 'wake' | 'jump';

function act(rig: Rig, action: Action): void {
  if (action === 'back') rig.client.backToTitle();
  else if (action === 'dispose') rig.client.dispose();
  else if (action === 'enter') rig.client.enter(8);
  else if (action === 'wake') rig.client.wake();
  else rig.timers.setNow(rig.timers.now + 15_000);
}

const ENTER_FROM = ['title', 'asleep', 'busy', 'full'];
const WAKE_FROM = ['asleep', 'busy', 'full'];

const cells = sites.flatMap((site) =>
  // enter() and wake() do nothing while Disconnected, so they are no action there
  (site.jumpable
    ? ['back', 'dispose', 'jump']
    : (['back', 'dispose', 'enter', 'wake'] as const)
  ).map((action) => [site.name, action as Action, site] as const),
);

describe('a listener that acts inside every announcement', () => {
  it.each(cells)('%s / %s', async (_name, action, site) => {
    script = site.serve;
    const rig = sim.rig('', { url });
    // what a second listener receives: a stale or missing notification shows there
    const second: NetEvent[] = [];
    let acted = false;
    let announced: NetEvent | undefined;
    let eventsAtAction = -1;
    let secondAtAction = -1;
    let connectsAtAction = -1;
    let hellosAtAction = -1;
    let connectsAfter = -1;
    let kindAtAction = '';
    let kindAfter = '';
    let pendingAfter = -1;
    rig.client.subscribe((event) => {
      if (acted || !site.at(event)) return;
      acted = true;
      announced = event;
      eventsAtAction = rig.events.length;
      secondAtAction = second.length;
      connectsAtAction = rig.connectAt.length;
      hellosAtAction = rig.count('HELLO');
      kindAtAction = rig.client.state.kind;
      act(rig, action);
      kindAfter = rig.client.state.kind;
      connectsAfter = rig.connectAt.length;
      // whatever the announcement's caller arms after the listener returns is seen here
      queueMicrotask(() => {
        pendingAfter = rig.timers.pending;
      });
    });
    rig.client.subscribe((event) => {
      second.push(event);
      // after a dispose the second listener tries to revive the session on everything it receives
      if (action === 'dispose' && acted) {
        rig.client.wake();
        rig.client.enter(9);
      }
    });
    rig.client.enter(7);
    await turns(40);
    expect(acted).toBe(true);
    const valid =
      (action === 'enter' && ENTER_FROM.includes(kindAtAction)) ||
      (action === 'wake' && WAKE_FROM.includes(kindAtAction));
    if (valid) await waitTurns(() => rig.count('HELLO') >= 2, 'the second HELLO');
    if (action !== 'enter' && action !== 'wake' && !(site.live && action === 'back')) {
      expect(pendingAfter).toBe(0);
    }
    // let every pending timer that could still fire do so
    await turns(10);
    rig.timers.advanceBy(60_000);
    await turns(40);
    expect(rig.client.listenerErrors).toEqual([]);
    expect(rig.reloads).toBe(0);
    expect(rig.count('SLEEP')).toBeLessThanOrEqual(1);
    const after = rig.events.slice(eventsAtAction);
    const secondAfter = second.slice(secondAtAction).filter((e) => e !== announced);
    const lastSeen = [...second].reverse().find((e) => e.type === 'state');
    if (action !== 'dispose' && lastSeen?.type === 'state') {
      expect(lastSeen.state).toEqual(rig.client.state);
    }

    if (action === 'dispose') {
      expect(after).toEqual([]);
      // unfiltered: not even the announcement being delivered reaches a later listener as a state
      expect(second.slice(secondAtAction).filter((e) => e.type === 'state')).toEqual([]);
      expect(secondAfter).toEqual([]);
      expect(rig.timers.pending).toBe(0);
      expect(rig.connectAt.length).toBe(connectsAtAction);
      expect(rig.count('HELLO')).toBe(hellosAtAction);
      expect(rig.count('RESUME')).toBe(0);
    } else if (action === 'back') {
      expect(rig.client.state.kind).toBe('title');
      expect(rig.timers.pending).toBe(0);
      // only the Title announcement itself may follow, to every listener
      expect(after.filter((e) => e.type !== 'state')).toEqual([]);
      expect(secondAfter.filter((e) => e.type !== 'state')).toEqual([]);
    } else if (action === 'jump') {
      expect(rig.client.state).toEqual({ kind: 'title', cause: 'grace_over' });
      expect(rig.timers.pending).toBe(0);
      expect(rig.count('RESUME')).toBe(0);
      expect(rig.connectAt.length).toBe(connectsAtAction);
    } else if (valid) {
      expect(kindAfter).toBe('loading');
      expect(connectsAfter).toBe(connectsAtAction + 1);
      expect(rig.count('HELLO')).toBe(2);
      expect(rig.io.sentLog.filter((m) => m.type === 'HELLO').map((m) => m.characterId)).toEqual([
        7,
        action === 'enter' ? 8 : 7,
      ]);
    } else {
      // not allowed from this state: nothing at all happens
      expect(kindAfter).toBe(kindAtAction);
      expect(connectsAfter).toBe(connectsAtAction);
      expect(rig.count('HELLO')).toBe(1);
    }
  });
});

describe('a listener that wakes the session inside the Busy, Full or Asleep announcement', () => {
  it.each([
    ['busy', ByeReason.busy],
    ['full', ByeReason.full],
    ['asleep', ByeReason.asleep],
  ] as const)(
    '%s: the second listener never sees the stale state after Loading',
    async (kind, reason) => {
      // the first connection is answered, every later one is left waiting
      script = (s) => {
        if (connections.length === 1) s.send(bye(reason));
      };
      const rig = sim.rig('', { url });
      const first: string[] = [];
      const secondStates: string[] = [];
      rig.client.subscribe((event) => {
        if (event.type !== 'state') return;
        first.push(event.state.kind);
        if (event.state.kind === kind) rig.client.wake();
      });
      rig.client.subscribe((event) => {
        if (event.type === 'state') secondStates.push(event.state.kind);
      });
      rig.client.enter(7);
      await waitTurns(() => rig.count('HELLO') >= 2, 'the wake HELLO');
      expect(first).toEqual(['loading', kind, 'loading']);
      expect(secondStates).toEqual(['loading', 'loading']);
      expect(rig.client.state).toEqual({ kind: 'loading' });
    },
  );
});

describe('a listener that disposes the session inside an announcement ends it', () => {
  it.each([
    ['busy', ByeReason.busy],
    ['full', ByeReason.full],
    ['asleep', ByeReason.asleep],
  ] as const)('%s: a later listener that wakes opens nothing', async (kind, reason) => {
    script = (s) => {
      if (connections.length === 1) s.send(bye(reason));
    };
    const rig = sim.rig('', { url });
    rig.client.subscribe((event) => {
      if (event.type === 'state' && event.state.kind === kind) rig.client.dispose();
    });
    const second: string[] = [];
    rig.client.subscribe((event) => {
      if (event.type !== 'state') return;
      second.push(event.state.kind);
      rig.client.wake();
    });
    rig.client.enter(7);
    await turns(40);
    const pendingAfterWake = rig.timers.pending;
    rig.timers.advanceBy(60_000);
    await turns(40);
    expect({
      hellos: rig.count('HELLO'),
      connects: connections.length,
      pendingAfterWake,
      second,
    }).toEqual({ hellos: 1, connects: 1, pendingAfterWake: 0, second: ['loading'] });
  });

  it('unavailable: a later listener that enters opens nothing', async () => {
    script = (s) => {
      if (connections.length === 1) s.send(bye(ByeReason.unavailable));
    };
    const rig = sim.rig('', { url });
    rig.client.subscribe((event) => {
      if (event.type === 'state' && event.state.kind === 'title') rig.client.dispose();
    });
    const second: string[] = [];
    rig.client.subscribe((event) => {
      if (event.type !== 'state') return;
      second.push(event.state.kind);
      rig.client.enter(8);
    });
    rig.client.enter(7);
    await turns(40);
    const pendingAfter = rig.timers.pending;
    rig.timers.advanceBy(60_000);
    await turns(40);
    expect({
      hellos: rig.count('HELLO'),
      connects: connections.length,
      pendingAfter,
      second,
    }).toEqual({ hellos: 1, connects: 1, pendingAfter: 0, second: ['loading'] });
  });
});

describe('a listener that leaves inside the outdated(protocol) announcement', () => {
  it.each(['backToTitle', 'dispose'] as const)('%s: no fault event follows', async (how) => {
    script = (s) => s.send(Uint8Array.from([0x7f]));
    const rig = sim.rig('', { url });
    const seen: NetEvent[] = [];
    rig.client.subscribe((event) => {
      if (event.type === 'state' && event.state.kind === 'outdated') {
        if (how === 'dispose') rig.client.dispose();
        else rig.client.backToTitle();
      }
    });
    rig.client.subscribe((event) => seen.push(event));
    rig.client.enter(7);
    await waitTurns(
      () => rig.events.some((e) => e.type === 'state' && e.state.kind === 'outdated'),
      'the fault',
    );
    await turns(20);
    expect(seen.some((e) => e.type === 'fault')).toBe(false);
    expect(rig.events.some((e) => e.type === 'fault')).toBe(false);
    expect(rig.timers.pending).toBe(0);
  });
});

describe('enter() and wake() are allowed from exactly the states the rules name', () => {
  const answer = (reason: number) => (s: ServerSocket) => {
    if (connections.length === 1) s.send(bye(reason));
  };
  const helloIds = (rig: Rig): number[] =>
    rig.io.sentLog.flatMap((m) => (m.type === 'HELLO' ? [m.characterId] : []));

  it('enter() from Title opens a socket and sends one HELLO with that id', async () => {
    script = () => undefined;
    const rig = sim.rig('', { url });
    expect(rig.client.state.kind).toBe('title');
    rig.client.wake();
    expect(rig.connectAt).toHaveLength(0);
    rig.client.enter(5);
    await waitTurns(() => rig.count('HELLO') >= 1, 'the HELLO');
    expect(helloIds(rig)).toEqual([5]);
  });

  it.each([
    ['asleep', ByeReason.asleep, 'enter'],
    ['busy', ByeReason.busy, 'enter'],
    ['full', ByeReason.full, 'enter'],
    ['asleep', ByeReason.asleep, 'wake'],
    ['busy', ByeReason.busy, 'wake'],
    ['full', ByeReason.full, 'wake'],
  ] as const)('from %s: %s sends exactly one HELLO', async (kind, reason, how) => {
    script = answer(reason);
    const rig = sim.rig('', { url });
    rig.client.enter(7);
    await waitTurns(() => rig.client.state.kind === kind, kind);
    if (how === 'enter') rig.client.enter(9);
    else rig.client.wake();
    expect(rig.client.state).toEqual({ kind: 'loading' });
    await waitTurns(() => rig.count('HELLO') >= 2, 'the second HELLO');
    await turns(10);
    expect(helloIds(rig)).toEqual([7, how === 'enter' ? 9 : 7]);
  });

  it.each([
    ['loading', () => undefined, 'loading'],
    ['world', (s: ServerSocket) => s.send(welcome()), 'world'],
    ['outdated', (s: ServerSocket) => s.send(Uint8Array.from([0x7f])), 'outdated'],
    [
      'disconnected',
      (s: ServerSocket) => {
        // only the first connection is served; the RESUME attempts are left waiting
        if (connections.length > 1) return;
        s.send(welcome());
        setImmediate(() => s.terminate());
      },
      'disconnected',
    ],
  ] as const)('from %s: enter() and wake() do nothing', async (_n, serve, kind) => {
    script = serve;
    const rig = sim.rig('', { url });
    rig.client.enter(7);
    await waitTurns(() => rig.client.state.kind === kind, kind);
    await turns(10);
    const connects = rig.connectAt.length;
    const hellos = rig.count('HELLO');
    rig.client.enter(9);
    rig.client.wake();
    expect(rig.connectAt).toHaveLength(connects);
    await turns(10);
    expect(rig.count('HELLO')).toBe(hellos);
    expect(rig.client.state.kind).toBe(kind);
  });
});

interface Extra {
  name: string;
  options?: RigOptions;
  serve: (socket: ServerSocket) => void;
  sleep?: (socket: ServerSocket) => void;
  // A fresh predicate per cell: the announcement the listener acts in.
  at: () => (event: NetEvent) => boolean;
  // Drives the session to the announcement (after enter(7)).
  drive?: (rig: Rig) => Promise<void>;
}

const mismatched = (): Uint8Array =>
  encodeServerFrame([{ ...WELCOME, worldHash: pack('b').loaded.hash }]);

const extras: Extra[] = [
  {
    name: 'mismatch Loading from Disconnected',
    serve: (s) => {
      if (connections.length === 1) {
        s.send(welcome());
        setImmediate(() => s.terminate());
      } else {
        s.send(mismatched());
      }
    },
    at: () => {
      let disconnected = false;
      return (e) => {
        if (e.type !== 'state') return false;
        if (e.state.kind === 'disconnected') disconnected = true;
        return disconnected && e.state.kind === 'loading';
      };
    },
  },
  {
    name: 'outdated(world) after a second mismatch',
    serve: (s) => s.send(mismatched()),
    at: () => state((s) => s.kind === 'outdated'),
  },
  {
    name: 'outdated(world) after a rejected reload()',
    options: { reload: () => Promise.reject(new Error('no pack')) },
    serve: (s) => s.send(mismatched()),
    at: () => state((s) => s.kind === 'outdated'),
  },
  {
    name: 'Title(connect_failed) by the load timeout',
    serve: () => undefined,
    at: () => state((s) => s.kind === 'title' && s.cause === 'connect_failed'),
    drive: async (rig) => {
      await turns(10);
      rig.timers.advanceBy(LOADING_TIMEOUT_MS + 1);
    },
  },
  {
    name: 'Title(connect_failed) by a raw close in Loading',
    serve: (s) => s.terminate(),
    at: () => state((s) => s.kind === 'title' && s.cause === 'connect_failed'),
  },
  {
    name: 'Title(back) by a raw close while leaving',
    serve: (s) => s.send(welcome()),
    sleep: (s) => s.terminate(),
    at: () => state((s) => s.kind === 'title' && s.cause === 'back'),
    drive: async (rig) => {
      await waitTurns(() => rig.client.state.kind === 'world', 'the world');
      rig.client.backToTitle();
    },
  },
];

describe('a listener that acts in the announcements where nothing runs after it', () => {
  it.each(
    extras.flatMap((e) => (['dispose', 'back'] as const).map((a) => [e.name, a, e] as const)),
  )('%s / %s', async (_name, action, extra) => {
    script = extra.serve;
    onSleep = extra.sleep;
    const rig = sim.rig('', { url, ...extra.options });
    const at = extra.at();
    const second: NetEvent[] = [];
    let acted = false;
    let secondAtAction = -1;
    let connectsAtAction = -1;
    let hellosAtAction = -1;
    let resumesAtAction = -1;
    let reloadsAtAction = -1;
    rig.client.subscribe((event) => {
      if (acted || !at(event)) return;
      acted = true;
      secondAtAction = second.length;
      connectsAtAction = rig.connectAt.length;
      hellosAtAction = rig.count('HELLO');
      resumesAtAction = rig.count('RESUME');
      reloadsAtAction = rig.reloads;
      act(rig, action);
    });
    rig.client.subscribe((event) => {
      second.push(event);
      // after a dispose the second listener tries to revive the session on everything it gets
      if (action === 'dispose' && acted) {
        rig.client.wake();
        rig.client.enter(9);
      }
    });
    rig.client.enter(7);
    await extra.drive?.(rig);
    await waitTurns(() => acted, 'the announcement');
    await turns(10);
    rig.timers.advanceBy(60_000);
    await turns(40);
    expect(rig.client.listenerErrors).toEqual([]);
    expect(rig.timers.pending).toBe(0);
    expect(rig.connectAt.length).toBe(connectsAtAction);
    expect(rig.count('HELLO')).toBe(hellosAtAction);
    expect(rig.count('RESUME')).toBe(resumesAtAction);
    expect(rig.reloads).toBe(reloadsAtAction);
    const states = second.slice(secondAtAction).filter((e) => e.type === 'state');
    if (action === 'dispose') {
      expect(states).toEqual([]);
    } else {
      expect(rig.client.state.kind).toBe('title');
      const last = [...second].reverse().find((e) => e.type === 'state');
      if (last?.type === 'state') expect(last.state).toEqual(rig.client.state);
    }
  });
});

describe('a CORRECT moves the anchor of the local prediction to the corrected pose', () => {
  it('after a correction past the wall the next frame walks on from there', async () => {
    // world A's wall is x 200 to 204: the pose before the correction is west of it, after it east
    script = (s) => {
      s.send(encodeServerFrame([{ ...WELCOME, spawnX: 194 * 64, spawnZ: 250 * 64 }]));
      setImmediate(() =>
        s.send(encodeServerFrame([{ type: 'CORRECT', x: 206 * 64, z: 250 * 64, heading: 64 }])),
      );
    };
    const rig = sim.rig('', { url });
    rig.client.enter(7);
    await waitTurns(() => rig.events.some((e) => e.type === 'correct'), 'the correction');
    const pose = rig.client.frame(200, { dirX: 1, dirZ: 0, run: true, jump: false });
    expect(pose?.x).toBeCloseTo(207, 6);
  });
});
