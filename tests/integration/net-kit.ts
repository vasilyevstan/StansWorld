import WebSocket from 'ws';
import {
  decodeClientFrame,
  decodeServerFrame,
  type ClientMessage,
  type ServerMessage,
} from '@stansworld/protocol';
import { createTestWorld, loadWorld, worldHash, type TestWorldVariant } from '@stansworld/world';
import {
  ActivityTracker,
  NetClient,
  type Cancel,
  type LoadedWorld,
  type NetEvent,
  type NetState,
  type NetTimings,
  type Timers,
  type VisibilitySource,
  type WebSocketLike,
} from '../../apps/web/src/net';
import { ORIGIN } from './harness';
import type { WsFixture } from './ws-harness';

// The kit the client tests share. Time is virtual: each client has its own manual timers and clock
// (with an offset of its own from the server's), and `Sim` moves them, the server fixture's clock
// and the server's tick together. After every step `settle()` waits, on counters and never on a
// real-time margin, until every frame a client sent has reached the server and every frame the
// server sent has reached a client socket.

export function pack(variant: TestWorldVariant): {
  files: ReturnType<typeof createTestWorld>;
  loaded: LoadedWorld;
} {
  const files = createTestWorld(variant);
  return {
    files,
    loaded: { world: loadWorld(files), hash: worldHash(files.terrain, files.decks, files.nav) },
  };
}

interface TimerEntry {
  at: number;
  seq: number;
  task: () => void;
  cancelled: boolean;
}

export class ManualTimers implements Timers {
  now = 0;
  // Timers due at the same instant run newest first (a tie the real event loop may break either way).
  newestFirst = false;
  private entries: TimerEntry[] = [];
  private seq = 0;

  // Moves the clock without running any timer: the instant a callback that is already queued
  // (a socket's open event) can observe while a timer is due but not yet dispatched.
  setNow(ms: number): void {
    this.now = ms;
  }

  after(ms: number, task: () => void): Cancel {
    const entry: TimerEntry = { at: this.now + ms, seq: this.seq++, task, cancelled: false };
    this.entries.push(entry);
    return () => {
      entry.cancelled = true;
    };
  }

  get pending(): number {
    return this.entries.filter((e) => !e.cancelled).length;
  }

  // Moves time forward, running every timer that falls due in order (a timer that arms another
  // inside the window sees it run too).
  advanceBy(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      this.entries = this.entries.filter((e) => !e.cancelled);
      const due = this.entries
        .filter((e) => e.at <= target)
        .sort((a, b) => a.at - b.at || (this.newestFirst ? b.seq - a.seq : a.seq - b.seq))[0];
      if (!due) break;
      this.entries.splice(this.entries.indexOf(due), 1);
      this.now = Math.max(this.now, due.at);
      due.task();
    }
    this.now = target;
  }
}

export class TestVisibility implements VisibilitySource {
  private isHidden = false;
  private readonly listeners = new Set<(hidden: boolean) => void>();
  hidden(): boolean {
    return this.isHidden;
  }
  subscribe(listener: (hidden: boolean) => void): Cancel {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  set(hidden: boolean): void {
    this.isHidden = hidden;
    for (const listener of [...this.listeners]) listener(hidden);
  }
}

export interface RigIo {
  sent: number;
  received: number;
  connecting: number;
  // While set, a socket's open event is parked in heldOpens instead of delivered.
  holdOpen: boolean;
  heldOpens: (() => void)[];
  sentLog: ClientMessage[];
  // Virtual client time (ms) of each entry of sentLog and receivedLog.
  sentAt: number[];
  receivedLog: ServerMessage[];
  receivedAt: number[];
  nowMs(): number;
  enqueue(run: () => void): void;
}

// The real `ws` client behind the client's socket port.
export class RealSocket implements WebSocketLike {
  binaryType = 'arraybuffer';
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly ws: WebSocket;
  private settled = false;

  constructor(
    url: string,
    headers: Record<string, string>,
    private readonly io: RigIo,
  ) {
    io.connecting++;
    const ws = new WebSocket(url, { headers });
    this.ws = ws;
    const settle = (): void => {
      if (this.settled) return;
      this.settled = true;
      io.connecting--;
    };
    ws.on('open', () => {
      settle();
      if (io.holdOpen) io.heldOpens.push(() => this.onopen?.({}));
      else io.enqueue(() => this.onopen?.({}));
    });
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      io.received++;
      const payload: unknown = isBinary
        ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
        : data.toString('utf8');
      io.enqueue(() => {
        if (isBinary) {
          try {
            for (const m of decodeServerFrame(new Uint8Array(payload as ArrayBuffer))) {
              io.receivedLog.push(m);
              io.receivedAt.push(io.nowMs());
            }
          } catch {
            // a frame the client will fault on; the log has nothing to add
          }
        }
        this.onmessage?.({ data: payload });
      });
    });
    ws.on('error', (error: Error) => {
      settle();
      io.enqueue(() => this.onerror?.(error));
    });
    ws.on('close', () => {
      settle();
      io.enqueue(() => this.onclose?.({}));
    });
  }

  send(data: Uint8Array): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.io.sent++;
    const messages = decodeClientFrame(data);
    this.io.sentLog.push(...messages);
    for (let i = 0; i < messages.length; i++) this.io.sentAt.push(this.io.nowMs());
    this.ws.send(data);
  }

  // Called right after the socket was really asked to close (the client's own close call).
  onCloseCalled: (() => void) | undefined;
  // The codes of every close call the client made.
  readonly closeCodes: (number | undefined)[] = [];

  // A browser's WebSocket.close(code) accepts only 1000 or 3000-4999 and throws otherwise.
  close(code?: number): void {
    if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) {
      throw new Error(`InvalidAccessError: close code ${code} is not allowed in a browser`);
    }
    this.closeCodes.push(code);
    this.ws.close(code);
    this.onCloseCalled?.();
  }
}

// A connection attempt that never gets anywhere.
export class DeadSocket implements WebSocketLike {
  binaryType = 'arraybuffer';
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send(): void {}
  close(): void {}
}

export interface Rig {
  client: NetClient;
  timers: ManualTimers;
  visibility: TestVisibility;
  activity: ActivityTracker;
  io: RigIo;
  sockets: RealSocket[];
  events: NetEvent[];
  states: NetState[];
  reloads: number;
  // Virtual client time of each connect() call (an attempt, whether or not it got through).
  connectAt: number[];
  // While set, new sockets never connect (a network that is down).
  blockConnect: boolean;
  // Local clock minus server wall clock is constant plus this rig's own offset.
  now(): number;
  count(type: ClientMessage['type']): number;
  // Delay of each frame the client receives, virtual ms (default: none).
  delay: (() => number) | undefined;
  release(): void;
  hook: ((dtMs: number) => void) | undefined;
}

export interface RigOptions {
  // The pack this client has loaded.
  variant?: TestWorldVariant;
  // What `reload()` fetches; it counts the calls. Default: the same pack.
  reloadTo?: TestWorldVariant;
  // Replaces `reload()` altogether (it still counts the calls): a deferred or failing fetch.
  reload?: () => LoadedWorld | Promise<LoadedWorld>;
  // Local clock offset from 0 (default: a different one per rig).
  base?: number;
  delay?: () => number;
  // Another server than the fixture's (for a server that sends what the real one never does).
  url?: string;
  // Shortened client timings (the test-build override of the app).
  timings?: Partial<NetTimings>;
}

let rigs = 0;

// Waits for `done()` by event-loop turns, never by a clock: a condition that never comes fails by
// assertion after a bounded number of turns.
export async function waitTurns(done: () => boolean, what: string): Promise<void> {
  for (let turns = 0; !done(); turns++) {
    if (turns > 50_000) throw new Error(`gave up waiting for ${what}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export class Sim {
  readonly rigs: Rig[] = [];
  private acc = 0;
  private readonly restore: (() => void)[] = [];
  private serverReceived = 0;
  private serverSent = 0;

  constructor(private readonly fx: WsFixture) {
    const room = fx.app.room as unknown as {
      connect: (playerId: Uint8Array, sink: unknown) => { receive: (bytes: Uint8Array) => void };
    };
    const connect = room.connect;
    room.connect = (playerId, sink) => {
      const session = connect.call(room, playerId, sink);
      const receive = session.receive;
      session.receive = (bytes: Uint8Array) => {
        this.serverReceived++;
        return receive.call(session, bytes);
      };
      return session;
    };
    this.restore.push(() => {
      room.connect = connect;
    });
    const proto = WebSocket.prototype as unknown as {
      send: (this: { _isServer?: boolean }, ...args: unknown[]) => void;
    };
    const send = proto.send;
    const countServerSend = (): void => {
      this.serverSent++;
    };
    proto.send = function (this: { _isServer?: boolean }, ...args: unknown[]) {
      if (this._isServer) countServerSend();
      return send.apply(this, args);
    };
    this.restore.push(() => {
      proto.send = send;
    });
  }

  dispose(): void {
    for (const restore of this.restore.reverse()) restore();
    this.restore.length = 0;
    for (const rig of this.rigs) rig.client.dispose();
  }

  // A client for a character of `player`; it has not entered yet.
  rig(cookie: string, options: RigOptions = {}): Rig {
    const index = rigs++;
    const timers = new ManualTimers();
    const visibility = new TestVisibility();
    const activity = new ActivityTracker();
    const queue: { due: number; run: () => void }[] = [];
    let lastDue = 0;
    const io: RigIo = {
      sent: 0,
      received: 0,
      connecting: 0,
      holdOpen: false,
      heldOpens: [],
      sentLog: [],
      sentAt: [],
      receivedLog: [],
      receivedAt: [],
      nowMs: () => timers.now,
      enqueue: (run) => {
        if (!rig.delay) return run();
        lastDue = Math.max(lastDue, timers.now + rig.delay());
        queue.push({ due: lastDue, run });
      },
    };
    const base = options.base ?? 1_000_000 + index * 7_919;
    const sockets: RealSocket[] = [];
    const variant = options.variant ?? 'a';
    const rig: Rig = {
      client: undefined as unknown as NetClient,
      timers,
      visibility,
      activity,
      io,
      sockets,
      events: [],
      states: [],
      reloads: 0,
      connectAt: [],
      blockConnect: false,
      now: () => base + timers.now,
      count: (type) => io.sentLog.filter((m) => m.type === type).length,
      delay: options.delay,
      release() {
        while (queue.length > 0 && queue[0].due <= timers.now) queue.shift()?.run();
      },
      hook: undefined,
    };
    rig.client = new NetClient({
      connect: () => {
        rig.connectAt.push(timers.now);
        if (rig.blockConnect) return new DeadSocket();
        const socket = new RealSocket(
          options.url ?? this.fx.url('/ws'),
          { origin: ORIGIN, cookie },
          io,
        );
        sockets.push(socket);
        return socket;
      },
      clock: { now: () => rig.now() },
      timers,
      visibility,
      activity,
      world: pack(variant).loaded,
      timings: options.timings,
      reload: () => {
        rig.reloads++;
        if (options.reload) return options.reload();
        return pack(options.reloadTo ?? variant).loaded;
      },
    });
    rig.client.subscribe((event) => {
      rig.events.push(event);
      if (event.type === 'state') rig.states.push(event.state);
    });
    this.rigs.push(rig);
    return rig;
  }

  private quiet(): boolean {
    let sent = 0;
    let received = 0;
    for (const rig of this.rigs) {
      if (rig.io.connecting > 0) return false;
      sent += rig.io.sent;
      received += rig.io.received;
    }
    return sent === this.serverReceived && received === this.serverSent;
  }

  // Waits (by counters, not by time) until everything sent has arrived.
  async settle(): Promise<void> {
    // Bounded by event-loop turns, never by a clock: a lost frame fails by assertion, not by a timer.
    for (let turns = 0; ; turns++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.quiet()) return;
      if (turns > 50_000) {
        throw new Error(
          `never quiet: server got ${this.serverReceived}, clients sent ${this.rigs
            .map((r) => r.io.sent)
            .join('+')}; server sent ${this.serverSent}, clients got ${this.rigs
            .map((r) => r.io.received)
            .join('+')}`,
        );
      }
    }
  }

  // Moves virtual time by `ms`: in `sub` ms steps every client's timers run, delayed frames are
  // released and `hook`s called; every 100 ms the server ticks, with a settle on both sides.
  async advance(ms: number, sub = 100): Promise<void> {
    for (let done = 0; done < ms; done += sub) {
      const d = Math.min(sub, ms - done);
      this.fx.clock.advance(d);
      for (const rig of this.rigs) {
        rig.timers.advanceBy(d);
        rig.release();
        rig.hook?.(d);
      }
      this.acc += d;
      if (this.acc >= 100) {
        this.acc -= 100;
        await this.settle();
        if (this.fx.sched.periods().includes(100)) this.fx.tick();
        await this.settle();
      }
    }
  }

  step(): Promise<void> {
    return this.advance(100);
  }

  // Steps until `done()` (checked after a settle), at most `maxSteps` of 100 ms.
  async until(done: () => boolean, what: string, maxSteps = 400): Promise<void> {
    for (let i = 0; i < maxSteps; i++) {
      await this.settle();
      if (done()) return;
      await this.step();
    }
    await this.settle();
    if (!done()) throw new Error(`gave up waiting for ${what}`);
  }

  // Enters a character and steps until the client is in the world.
  async enter(rig: Rig, characterId: number): Promise<void> {
    rig.client.enter(characterId);
    await this.until(() => rig.client.state.kind === 'world', 'the world');
    await this.step();
  }
}
