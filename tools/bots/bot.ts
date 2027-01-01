import WebSocket from 'ws';
import {
  Motion,
  PROFILE_REQ_MAX,
  PROTOCOL_VERSION,
  decodeServerFrame,
  dequantise,
  encodeClientFrame,
  encodeServerFrame,
  quantise,
  serverTick,
  unwrapTick,
  wireBytes,
  type ClientMessage,
  type ServerMessage,
} from '@stansworld/protocol';
import { Meter } from './meter';
import { BotWorld } from './world';

// The client's own cadence. These are literals on purpose: they are what a client does, not what
// the server's tick is, so a server build that ticks faster cannot change them.
export const MOVE_INTERVAL_MS = 100;
export const KEEP_ALIVE_MS = 20_000;
export const PING_MS = 60_000;
export const WALK_M_PER_S = 2.5;
export const PROFILE_REQ_GAP_MS = 250;

export type Decode = (bytes: Uint8Array) => ServerMessage[];

export interface WalkPlan {
  // The bot walks along z between these two bounds (metres) at walking speed, turning at each end.
  minZ: number;
  maxZ: number;
}

export interface BotOptions {
  url: string;
  headers: Record<string, string>;
  characterId: number;
  // The frame decoder; a test swaps in a broken one to prove the gates notice.
  decode?: Decode;
  // false: after the opening HELLO the bot sends nothing at all (no MOVE, keep-alive or PING).
  sender?: boolean;
  // false: the bot never asks for a profile.
  profiles?: boolean;
  walk?: WalkPlan;
}

export interface Faults {
  // Every outgoing frame waits this long (injected-clock ms) before it is written.
  delayMs: number;
  // While true, outgoing frames are held; clearing it releases them all at once (a burst).
  hold: boolean;
  // The next n outgoing frames are silently dropped before they reach the socket.
  loseNext: number;
  lost: number;
}

interface Held {
  releaseAt: number;
  frame: Uint8Array;
  type: string;
}

// A real `ws` client that speaks packages/protocol. Time is injected: the driver calls `tick(now)`
// with the clock's reading and everything the bot does on a timer happens inside that call.
export class Bot {
  readonly world = new BotWorld();
  readonly meter = new Meter();
  readonly faults: Faults = { delayMs: 0, hold: false, loseNext: 0, lost: 0 };
  readonly byes: number[] = [];
  readonly corrects: { x: number; z: number }[] = [];
  readonly errors: string[] = [];
  // Frames whose decoded messages do not re-encode to the payload's length: a decoder that lost
  // or invented records.
  mismatchedFrames = 0;
  framesSent = 0;
  // Frames written on the current connection (the server counts frames per connection).
  connFramesSent = 0;
  // Server wire bytes processed on the current connection (frames only, not the handshake).
  connWireDown = 0;
  // The server said goodbye on the current connection (its close frame follows).
  connBye = false;
  welcomeCount = 0;
  hidden = false;
  closed = true;
  closeCode: number | undefined;
  handshakeRead = 0;
  handshakeWritten = 0;
  // Where the bot stands, in metres (set by WELCOME, moved by its own walking and by CORRECT).
  x = 0;
  z = 0;
  heading = 0;
  slot = -1;

  private ws: WebSocket | undefined;
  private now = 0;
  private welcomeServerTime = 0;
  private welcomeNow = 0;
  private timersStart = 0;
  private welcomePending = false;
  private nextMove = 0;
  private nextKeepAlive = 0;
  private nextPing = 0;
  private lastProfileReq = Number.NEGATIVE_INFINITY;
  private walking = false;
  private direction = 1;
  private resync = false;
  private held: Held[] = [];
  private readonly decode: Decode;
  private readonly sender: boolean;
  private readonly profiles: boolean;
  private walk: WalkPlan | undefined;

  constructor(private readonly options: BotOptions) {
    this.decode = options.decode ?? decodeServerFrame;
    this.sender = options.sender ?? true;
    this.profiles = options.profiles ?? true;
    this.walk = options.walk;
  }

  get characterId(): number {
    return this.options.characterId;
  }

  get socket(): import('node:net').Socket {
    return (this.ws as unknown as { _socket: import('node:net').Socket })._socket;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  get welcomed(): boolean {
    return this.welcomeCount > 0 && !this.welcomePending;
  }

  // Opens a socket and sends HELLO (a wake) or RESUME (a reconnect inside the grace).
  open(kind: 'hello' | 'resume' = 'hello', now = this.now): Promise<void> {
    this.now = now;
    this.connFramesSent = 0;
    this.connWireDown = 0;
    this.connBye = false;
    this.closeCode = undefined;
    this.held = [];
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.options.url, { headers: this.options.headers });
      this.ws = ws;
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) this.onFrame(new Uint8Array(data));
      });
      ws.on('close', (code: number) => {
        this.closed = true;
        this.closeCode = code;
      });
      ws.on('error', (error: Error) => {
        this.errors.push(error.message);
        reject(error);
      });
      ws.once('unexpected-response', (_req, res) =>
        reject(new Error(`upgrade refused: ${res.statusCode}`)),
      );
      ws.once('open', () => {
        this.closed = false;
        this.handshakeRead = this.socket.bytesRead;
        this.handshakeWritten = this.socket.bytesWritten;
        this.write(
          encodeClientFrame([
            {
              type: kind === 'hello' ? 'HELLO' : 'RESUME',
              version: PROTOCOL_VERSION,
              characterId: this.options.characterId,
            },
          ]),
          kind === 'hello' ? 'HELLO' : 'RESUME',
        );
        resolve();
      });
    });
  }

  // Drops the connection without a goodbye (a network loss); `open('resume')` comes back.
  drop(): void {
    this.ws?.terminate();
  }

  // Tab hidden: tell the server, then stop everything timed. Tab visible again: wake with HELLO.
  hide(): void {
    if (this.hidden) return;
    this.hidden = true;
    this.walking = false;
    if (this.connected) this.write(encodeClientFrame([{ type: 'SLEEP' }]), 'SLEEP');
  }

  async show(open: (kind: 'hello') => Promise<void> = (kind) => this.open(kind)): Promise<void> {
    if (!this.hidden) return;
    this.hidden = false;
    if (this.closed) await open('hello');
  }

  stall(): void {
    this.socket.pause();
  }

  unstall(): void {
    this.socket.resume();
  }

  // Starts walking at the next tick (after the WELCOME).
  startWalking(plan?: WalkPlan): void {
    if (plan) this.walk = plan;
    this.walking = this.walk !== undefined;
  }

  stopWalking(): void {
    if (!this.walking) return;
    this.walking = false;
    this.sendNow({ type: 'MOVE', ...this.position(), state: Motion.idle });
  }

  // A scripted MOVE (metres), sent at once: a test uses it to step over a cell border.
  moveTo(x: number, z: number, heading = this.heading, state: number = Motion.walk): void {
    this.x = x;
    this.z = z;
    this.heading = heading;
    this.sendNow({ type: 'MOVE', ...this.position(), state });
  }

  sendNow(message: ClientMessage): void {
    if (this.sender) this.transmit(message);
  }

  tick(now: number): void {
    this.now = now;
    this.release();
    if (this.welcomeCount === 0 || !this.connected) return;
    if (this.welcomePending) {
      this.welcomePending = false;
      this.timersStart = now;
      this.nextMove = now;
      this.nextKeepAlive = now + KEEP_ALIVE_MS;
      this.nextPing = now + PING_MS;
      if (this.walk && this.options.walk) this.walking = true;
    }
    if (!this.sender || this.hidden) return;
    const walking = this.walking;
    if (this.resync) {
      this.resync = false;
      this.transmit({ type: 'MOVE', ...this.position(), state: Motion.idle });
    }
    if (walking && now >= this.nextMove) {
      this.nextMove += MOVE_INTERVAL_MS;
      this.step();
      this.transmit({ type: 'MOVE', ...this.position(), state: Motion.walk });
    }
    if (now >= this.nextKeepAlive) {
      this.nextKeepAlive += KEEP_ALIVE_MS;
      this.transmit({ type: walking ? 'ACTIVE' : 'HEARTBEAT' });
    }
    if (now >= this.nextPing) {
      this.nextPing += PING_MS;
      this.transmit({ type: 'PING', t: Math.floor(now) % 2 ** 32 });
    }
    if (this.profiles && now - this.lastProfileReq >= PROFILE_REQ_GAP_MS) {
      const ids = this.world
        .missingProfiles(quantise(this.x), quantise(this.z))
        .slice(0, PROFILE_REQ_MAX);
      if (ids.length > 0) {
        this.lastProfileReq = now;
        for (const id of ids) this.world.requested.add(id);
        this.transmit({ type: 'PROFILE_REQ', ids });
      }
    }
  }

  // Nothing left to ask for and nothing asked for is still on its way.
  profilesSettled(): boolean {
    return (
      this.world.requested.size === 0 &&
      this.world.missingProfiles(quantise(this.x), quantise(this.z)).length === 0
    );
  }

  // The moment the last WELCOME was handled by tick(): time zero of the idle windows.
  get sessionStartedAt(): number {
    return this.timersStart;
  }

  // The synchronised server tick now (WELCOME's server time advanced by the injected clock).
  syncedTick(): number {
    return serverTick(this.welcomeServerTime + (this.now - this.welcomeNow));
  }

  private position(): { x: number; z: number; heading: number } {
    return { x: quantise(this.x), z: quantise(this.z), heading: this.heading };
  }

  private step(): void {
    const plan = this.walk!;
    const stepM = (WALK_M_PER_S * MOVE_INTERVAL_MS) / 1000;
    let next = this.z + this.direction * stepM;
    if (next > plan.maxZ || next < plan.minZ) {
      this.direction = -this.direction;
      next = this.z + this.direction * stepM;
    }
    this.z = next;
    this.heading = this.direction > 0 ? 0 : 128;
  }

  private transmit(message: ClientMessage): void {
    const frame = encodeClientFrame([message]);
    if (this.faults.loseNext > 0) {
      this.faults.loseNext -= 1;
      this.faults.lost += 1;
      return;
    }
    if (this.faults.hold || this.faults.delayMs > 0) {
      this.held.push({ releaseAt: this.now + this.faults.delayMs, frame, type: message.type });
      return;
    }
    this.write(frame, message.type);
  }

  private release(): void {
    if (this.faults.hold) return;
    while (this.held.length > 0 && this.held[0].releaseAt <= this.now) {
      const { frame, type } = this.held.shift()!;
      this.write(frame, type);
    }
  }

  private write(frame: Uint8Array, type: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(frame);
    this.framesSent += 1;
    this.connFramesSent += 1;
    this.meter.up(this.now, wireBytes('client', frame.length), type);
  }

  private onFrame(payload: Uint8Array): void {
    let messages: ServerMessage[];
    try {
      messages = this.decode(payload);
    } catch (error) {
      this.errors.push(error instanceof Error ? error.message : String(error));
      this.ws?.close(1002);
      return;
    }
    const canonical = messages.length === 0 ? 0 : encodeServerFrame(messages).length;
    if (canonical !== payload.length) this.mismatchedFrames += 1;
    this.connWireDown += wireBytes('server', payload.length);
    const movers: number[] = [];
    const ticks: number[] = [];
    for (const message of messages) {
      this.world.apply(message);
      switch (message.type) {
        case 'WELCOME':
          this.welcomeCount += 1;
          this.welcomePending = true;
          this.welcomeServerTime = message.serverTime;
          this.welcomeNow = this.now;
          this.slot = message.slot;
          this.x = dequantise(message.spawnX);
          this.z = dequantise(message.spawnZ);
          this.heading = message.spawnHeading;
          this.walking = false;
          break;
        case 'UPDATE':
          ticks.push(unwrapTick(this.syncedTick(), message.tick));
          for (const mover of message.movers) movers.push(mover.slot);
          break;
        case 'CORRECT':
          this.corrects.push({ x: message.x, z: message.z });
          this.x = dequantise(message.x);
          this.z = dequantise(message.z);
          this.heading = message.heading;
          this.resync = true;
          break;
        case 'BYE':
          this.byes.push(message.reason);
          this.connBye = true;
          break;
        default:
          break;
      }
    }
    this.meter.down({
      t: this.now,
      bytes: wireBytes('server', payload.length),
      types: messages.map((m) => m.type),
      movers,
      ticks,
    });
  }
}
