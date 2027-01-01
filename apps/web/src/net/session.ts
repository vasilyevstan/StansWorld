import {
  ByeReason,
  PROTOCOL_VERSION,
  TICK_RATE_HZ,
  decodeServerFrame,
  dequantise,
  encodeClientFrame,
  type ClientMessage,
  type ServerMessage,
} from '@stansworld/protocol';
import {
  AWAKE_DRAW_RANGE_M,
  CLOSE_FAULT,
  CLOSE_LOAD_TIMEOUT,
  CLOSE_NORMAL,
  DEFAULT_TIMINGS,
  LOADING_TIMEOUT_MS,
  PROFILE_WINDOW_MS,
  RESUME_RETRY_MS,
  type NetTimings,
} from './constants';
import { ClockSync, echoRoundTrip, echoStamp } from './clockSync';
import { renderTimeMs, type Pose } from './interpolation';
import { MoveSender } from './mover';
import type {
  ActivitySource,
  Cancel,
  Clock,
  LoadedWorld,
  Timers,
  VisibilitySource,
  WebSocketLike,
} from './ports';
import { LocalPlayer, type MoveIntent } from './prediction';
import { ProfilePlanner } from './profiles';
import { WorldView, type DrawnRemote } from './worldView';

// The client state machine of plan 8.1.
export type NetState =
  | { kind: 'title'; cause: 'start' | 'connect_failed' | 'grace_over' | 'unavailable' | 'back' }
  | { kind: 'loading' }
  | { kind: 'world' }
  | { kind: 'asleep'; cause: 'asleep' | 'restart' | 'kicked' }
  | { kind: 'disconnected' }
  | { kind: 'busy' }
  | { kind: 'full' }
  | { kind: 'outdated'; cause: 'version' | 'protocol' | 'world' };

export type NetEvent =
  | { type: 'state'; state: NetState }
  | {
      type: 'welcome';
      resumed: boolean;
      slot: number;
      x: number;
      z: number;
      heading: number;
      seed: number;
      epoch: number;
    }
  | { type: 'correct'; x: number; z: number; heading: number }
  | { type: 'reject'; reason: number }
  | { type: 'fault'; message: string };

export interface NetDeps {
  // Opens a new socket to the server (not yet open; the client waits for `onopen`).
  connect(): WebSocketLike;
  clock: Clock;
  timers: Timers;
  visibility: VisibilitySource;
  activity: ActivitySource;
  // The world pack that is loaded now.
  world: LoadedWorld;
  // Called when WELCOME's worldHash is not the loaded pack's: fetch the current pack (a page
  // reload in the app). The client then wakes again with HELLO.
  reload(): LoadedWorld | Promise<LoadedWorld>;
  // Shortened keep-alive, ping, hidden-tab and grace timings; only a build for tests passes this.
  timings?: Partial<NetTimings>;
}

type Phase = 'hello' | 'resume';

const FRAME_BYTES = (data: unknown): Uint8Array | undefined => {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return undefined;
};

export class NetClient {
  readonly view = new WorldView();
  readonly clockSync = new ClockSync();
  readonly mover = new MoveSender();
  readonly planner = new ProfilePlanner(this.view.profiles);
  player: LocalPlayer;
  slot = -1;

  private loaded: LoadedWorld;
  private current: NetState = { kind: 'title', cause: 'start' };
  private characterId = 0;
  private socket: WebSocketLike | undefined;
  private phase: Phase = 'hello';
  private sentAtMs = 0;
  // A SLEEP is on its way: 'hidden' (a tab hidden too long) or 'title' (back to title).
  private sleepRequested: 'hidden' | 'title' | undefined;
  private reloaded = false;
  private leaving = false;
  private epoch = 0;
  // The RESUME grace never restarts: no attempt opens or sends at or after this local time.
  private graceEndsAtMs = Infinity;
  // Since when the tab has been hidden (local time); it survives a RESUME, a HELLO starts afresh.
  private hiddenSinceMs: number | undefined;
  private lastProfilePlanMs = -Infinity;
  private readonly listeners = new Set<(event: NetEvent) => void>();
  private readonly cancels = new Map<string, Cancel>();
  private readonly unsubscribeVisibility: Cancel;
  private readonly timings: NetTimings;
  listenerErrors: unknown[] = [];

  constructor(private readonly deps: NetDeps) {
    this.timings = { ...DEFAULT_TIMINGS, ...deps.timings };
    this.loaded = deps.world;
    this.player = new LocalPlayer(deps.world.world);
    this.unsubscribeVisibility = deps.visibility.subscribe((hidden) => this.onVisibility(hidden));
  }

  get state(): NetState {
    return this.current;
  }

  subscribe(listener: (event: NetEvent) => void): Cancel {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.unsubscribeVisibility();
    this.detach(CLOSE_NORMAL);
    this.cancelAll();
    this.epoch++;
  }

  // Title to Loading: HELLO for this character (it takes the character over if it is awake).
  enter(characterId: number): void {
    if (!['title', 'asleep', 'busy', 'full'].includes(this.current.kind)) return;
    this.characterId = characterId;
    this.reloaded = false;
    this.openSocket('hello');
  }

  // From Asleep, Busy or Full: HELLO again. A sleeper is never woken automatically.
  wake(): void {
    if (!['asleep', 'busy', 'full'].includes(this.current.kind)) return;
    this.reloaded = false;
    this.openSocket('hello');
  }

  // World: SLEEP, and the BYE(asleep) that follows leads to Title. Elsewhere straight to Title.
  backToTitle(): void {
    const kind = this.current.kind;
    if (kind === 'world' && !this.leaving) {
      this.leaving = true;
      this.sleepRequested = 'title';
      this.send({ type: 'SLEEP' });
      return;
    }
    if (kind === 'title') return;
    this.epoch++;
    this.toTitle('back');
  }

  // One frame of the world: predicts the local player, sends a due MOVE, asks for profiles.
  frame(dtMs: number, intent: MoveIntent): Pose | undefined {
    if (this.current.kind !== 'world' || this.sleepRequested) return undefined;
    this.player.step(dtMs / 1000, intent);
    const now = this.deps.clock.now();
    const move = this.mover.next(
      {
        x: this.player.x,
        z: this.player.z,
        heading: this.player.heading,
        state: this.player.state,
      },
      now,
    );
    if (move) {
      this.player.anchorAt(move.x, move.z);
      this.send(move);
    }
    this.pumpProfiles();
    return {
      x: this.player.x,
      z: this.player.z,
      heading: this.player.heading,
      state: this.player.state,
    };
  }

  // Remote players as drawn `dtMs` after the previous call.
  remotePoses(dtMs: number): DrawnRemote[] {
    if (this.current.kind !== 'world' || !this.clockSync.synced) return [];
    const server = this.clockSync.serverNow(this.deps.clock.now());
    return this.view.drawRemotes(renderTimeMs(server), dtMs);
  }

  // Sends the PROFILE_REQs that are due for what is drawn (at most 4 a second, 48 ids each).
  pumpProfiles(): void {
    if (this.current.kind !== 'world') return;
    const now = this.deps.clock.now();
    if (now - this.lastProfilePlanMs < PROFILE_WINDOW_MS / 10) return;
    this.lastProfilePlanMs = now;
    const wanted = this.view.wantedProfiles(this.player.x, this.player.z, AWAKE_DRAW_RANGE_M);
    for (const ids of this.planner.plan(wanted, now).requests) {
      this.send({ type: 'PROFILE_REQ', ids });
    }
  }

  // ---- sockets

  private openSocket(phase: Phase): void {
    this.detach(CLOSE_NORMAL);
    // The detach above may have let time pass: the deadline is read right before connecting.
    if (phase === 'resume' && this.deps.clock.now() >= this.graceEndsAtMs) {
      this.endGrace();
      return;
    }
    this.phase = phase;
    const socket = this.deps.connect();
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    const own = (): boolean => this.socket === socket;
    socket.onopen = () => {
      if (!own()) return;
      this.guard(() => {
        const now = this.deps.clock.now();
        if (phase === 'resume' && now >= this.graceEndsAtMs) return;
        this.sentAtMs = now;
        this.send({
          type: phase === 'hello' ? 'HELLO' : 'RESUME',
          version: PROTOCOL_VERSION,
          characterId: this.characterId,
        });
      });
    };
    socket.onmessage = (event) => {
      if (own()) this.guard(() => this.onData(event.data));
    };
    socket.onclose = () => {
      if (own()) this.guard(() => this.onSocketEnd());
    };
    socket.onerror = () => {
      if (own()) this.guard(() => this.onSocketEnd());
    };
    if (phase === 'hello') {
      const epoch = this.epoch;
      this.setState({ kind: 'loading' });
      if (epoch !== this.epoch) return;
      this.arm('loading', LOADING_TIMEOUT_MS, () => {
        this.detach(CLOSE_LOAD_TIMEOUT);
        this.toTitle('connect_failed');
      });
    } else {
      // An attempt that neither succeeds nor fails is replaced every second until the grace ends.
      this.arm('retry', RESUME_RETRY_MS, () => {
        if (this.deps.clock.now() >= this.graceEndsAtMs) return;
        this.openSocket('resume');
      });
    }
  }

  // Forgets the socket (its late events are ignored) and closes it.
  private detach(code: number): void {
    const socket = this.socket;
    this.socket = undefined;
    this.closeSocket(socket, code);
  }

  private send(message: ClientMessage): void {
    const socket = this.socket;
    if (!socket) return;
    try {
      socket.send(encodeClientFrame([message]));
    } catch {
      // a dead socket reports itself through onclose
    }
  }

  // Nothing thrown inside a socket callback may escape: any failure ends the session as a fault.
  private guard(task: () => void): void {
    try {
      task();
    } catch (error) {
      this.fault(error instanceof Error ? error.message : String(error));
    }
  }

  private fault(message: string): void {
    this.detach(CLOSE_FAULT);
    this.cancelAll();
    const epoch = ++this.epoch;
    this.leaving = false;
    this.sleepRequested = undefined;
    this.setState({ kind: 'outdated', cause: 'protocol' });
    // A listener may have left inside the announcement.
    if (epoch !== this.epoch) return;
    this.emit({ type: 'fault', message });
  }

  // ---- incoming

  private onData(data: unknown): void {
    const bytes = FRAME_BYTES(data);
    if (!bytes) {
      this.fault('the server sent a text frame');
      return;
    }
    let messages: ServerMessage[];
    try {
      messages = decodeServerFrame(bytes);
    } catch (error) {
      this.fault(error instanceof Error ? error.message : 'undecodable frame');
      return;
    }
    const socket = this.socket;
    for (const message of messages) {
      if (this.socket !== socket) return;
      this.onMessage(message);
    }
  }

  private onMessage(message: ServerMessage): void {
    if (message.type === 'BYE') {
      this.onBye(message.reason);
      return;
    }
    if (message.type === 'WELCOME') {
      this.onWelcome(message);
      return;
    }
    if (this.current.kind !== 'world') {
      this.fault(`${message.type} before WELCOME`);
      return;
    }
    const now = this.deps.clock.now();
    switch (message.type) {
      case 'PONG': {
        const rtt = echoRoundTrip(now, message.t);
        if (rtt !== null) {
          this.clockSync.add({
            sentAt: now - rtt,
            receivedAt: now,
            serverTime: message.serverTime,
          });
        }
        return;
      }
      case 'CORRECT': {
        const x = dequantise(message.x);
        const z = dequantise(message.z);
        this.player.reset(x, z, message.heading);
        this.send(this.mover.afterCorrect(message, now));
        this.emit({ type: 'correct', x, z, heading: message.heading });
        return;
      }
      case 'REJECT':
        this.emit({ type: 'reject', reason: message.reason });
        return;
      case 'PROFILE':
        this.planner.answered(message.id);
        this.view.apply(message, this.clockSync.serverNow(now));
        return;
      default:
        this.view.apply(message, this.clockSync.serverNow(now));
    }
  }

  private onWelcome(message: Extract<ServerMessage, { type: 'WELCOME' }>): void {
    const waiting = this.current.kind === 'loading' || this.current.kind === 'disconnected';
    if (!waiting) {
      this.fault('WELCOME in a session that is already running');
      return;
    }
    if (message.version !== PROTOCOL_VERSION || message.tickRate !== TICK_RATE_HZ) {
      this.detach(CLOSE_NORMAL);
      this.cancelAll();
      this.setState({ kind: 'outdated', cause: 'version' });
      return;
    }
    const resumed = this.phase === 'resume';
    // A session starts from nothing: the resend that follows WELCOME rebuilds the world.
    this.view.clear();
    this.planner.reset();
    this.clockSync.reset();
    this.clockSync.add({
      sentAt: this.sentAtMs,
      receivedAt: this.deps.clock.now(),
      serverTime: message.serverTime,
    });

    if (message.worldHash !== this.loaded.hash) {
      this.onWorldMismatch();
      return;
    }
    this.reloaded = false;
    this.cancelAll();
    // Input from before this session is not activity in it.
    this.deps.activity.consumeInput();
    this.slot = message.slot;
    const x = dequantise(message.spawnX);
    const z = dequantise(message.spawnZ);
    this.player = new LocalPlayer(this.loaded.world);
    this.player.reset(x, z, message.spawnHeading);
    this.mover.reset({ x: message.spawnX, z: message.spawnZ, heading: message.spawnHeading });
    this.leaving = false;
    this.sleepRequested = undefined;
    this.lastProfilePlanMs = -Infinity;
    const epoch = this.epoch;
    this.setState({ kind: 'world' });
    // A listener may have gone Back, disposed or moved the session on inside the announcement.
    if (epoch !== this.epoch || this.leaving || this.sleepRequested) return;
    this.armActivity();
    this.armPing();
    const now = this.deps.clock.now();
    if (!this.deps.visibility.hidden()) this.hiddenSinceMs = undefined;
    else if (!resumed || this.hiddenSinceMs === undefined) this.hiddenSinceMs = now;
    if (this.hiddenSinceMs !== undefined) this.armHidden(now - this.hiddenSinceMs);
    this.emit({
      type: 'welcome',
      resumed,
      slot: message.slot,
      x,
      z,
      heading: message.spawnHeading,
      seed: message.seed,
      epoch: message.epoch,
    });
  }

  // The server runs another world pack: no MOVE is sent; the app reloads and wakes again with
  // HELLO, which takes the character over. A pack that is still wrong after the reload is a
  // dead end (outdated).
  private onWorldMismatch(): void {
    const socket = this.socket;
    this.socket = undefined;
    this.cancelAll();
    if (this.reloaded) {
      this.closeSocket(socket, CLOSE_NORMAL);
      this.setState({ kind: 'outdated', cause: 'world' });
      return;
    }
    this.reloaded = true;
    const epoch = ++this.epoch;
    this.setState({ kind: 'loading' });
    if (epoch !== this.epoch) {
      this.closeSocket(socket, CLOSE_NORMAL);
      return;
    }
    // HELLO only once the old socket is gone: while the server still holds it, the same character
    // is BYE(busy).
    const closed = new Promise<void>((resolve) => {
      if (!socket) return resolve();
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = () => resolve();
      socket.onerror = () => resolve();
      this.arm('close-wait', LOADING_TIMEOUT_MS, () => resolve());
      try {
        socket.close(CLOSE_NORMAL);
      } catch {
        resolve();
      }
    });
    void closed
      .then(() => {
        if (epoch !== this.epoch) return undefined;
        return this.deps.reload();
      })
      .then(
        (pack) => {
          if (!pack || epoch !== this.epoch) return;
          this.cancel('close-wait');
          this.loaded = pack;
          this.player = new LocalPlayer(pack.world);
          this.openSocket('hello');
        },
        () => {
          if (epoch !== this.epoch) return;
          this.cancel('close-wait');
          this.setState({ kind: 'outdated', cause: 'world' });
        },
      );
  }

  private closeSocket(socket: WebSocketLike | undefined, code: number): void {
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close(code);
    } catch {
      // already closed
    }
  }

  private onBye(reason: number): void {
    const leaving = this.leaving;
    this.detach(CLOSE_NORMAL);
    this.cancelAll();
    this.leaving = false;
    this.sleepRequested = undefined;
    this.epoch++;
    if (reason === ByeReason.version) {
      this.setState({ kind: 'outdated', cause: 'version' });
    } else if (leaving) {
      this.setState({ kind: 'title', cause: 'back' });
    } else if (reason === ByeReason.asleep) {
      this.setState({ kind: 'asleep', cause: 'asleep' });
    } else if (reason === ByeReason.busy) {
      this.setState({ kind: 'busy' });
    } else if (reason === ByeReason.full) {
      this.setState({ kind: 'full' });
    } else if (reason === ByeReason.restart) {
      this.setState({ kind: 'asleep', cause: 'restart' });
    } else if (reason === ByeReason.unavailable) {
      this.setState({ kind: 'title', cause: 'unavailable' });
    } else {
      this.setState({ kind: 'asleep', cause: 'kicked' });
    }
  }

  // A close or error without BYE.
  private onSocketEnd(): void {
    this.detach(CLOSE_NORMAL);
    const kind = this.current.kind;
    if (this.leaving) {
      this.cancelAll();
      this.leaving = false;
      this.sleepRequested = undefined;
      this.toTitle('back');
    } else if (kind === 'world') {
      this.startGrace();
    } else if (kind === 'disconnected') {
      // the retry timer armed with the attempt opens the next one
    } else if (kind === 'loading') {
      this.cancelAll();
      this.toTitle('connect_failed');
    }
  }

  // The server keeps the character awake for GRACE_MS: RESUME at once and every second until the
  // grace is over.
  private startGrace(): void {
    this.cancelAll();
    this.graceEndsAtMs = this.deps.clock.now() + this.timings.graceMs;
    const epoch = this.epoch;
    this.setState({ kind: 'disconnected' });
    if (epoch !== this.epoch) return;
    // A listener may have let time pass inside the announcement.
    const left = this.graceEndsAtMs - this.deps.clock.now();
    if (left <= 0) {
      this.endGrace();
      return;
    }
    this.arm('grace', left, () => this.endGrace());
    this.openSocket('resume');
  }

  private endGrace(): void {
    this.cancelAll();
    this.detach(CLOSE_NORMAL);
    this.epoch++;
    this.toTitle('grace_over');
  }

  // ---- timers

  private armActivity(): void {
    this.arm('activity', this.timings.activityMs, () => {
      if (!this.sleepRequested) {
        this.send({ type: this.deps.activity.consumeInput() ? 'ACTIVE' : 'HEARTBEAT' });
      }
      this.armActivity();
    });
  }

  private armPing(): void {
    this.arm('ping', this.timings.pingMs, () => {
      if (!this.sleepRequested) {
        this.send({ type: 'PING', t: echoStamp(this.deps.clock.now()) });
      }
      this.armPing();
    });
  }

  private onVisibility(hidden: boolean): void {
    if (!hidden) this.hiddenSinceMs = undefined;
    else this.hiddenSinceMs ??= this.deps.clock.now();
    if (this.current.kind !== 'world') return;
    if (hidden) this.armHidden(0);
    else this.cancel('hidden');
  }

  // SLEEP goes out when the tab has been hidden HIDDEN_SLEEP_MS in all, `hiddenForMs` of it already.
  private armHidden(hiddenForMs: number): void {
    this.cancel('hidden');
    this.arm('hidden', Math.max(0, this.timings.hiddenSleepMs - hiddenForMs), () => {
      if (this.current.kind !== 'world' || this.sleepRequested) return;
      this.sleepRequested = 'hidden';
      this.send({ type: 'SLEEP' });
    });
  }

  private arm(name: string, ms: number, task: () => void): void {
    this.cancel(name);
    this.cancels.set(
      name,
      this.deps.timers.after(ms, () => {
        this.cancels.delete(name);
        this.guard(task);
      }),
    );
  }

  private cancel(name: string): void {
    this.cancels.get(name)?.();
    this.cancels.delete(name);
  }

  private cancelAll(): void {
    for (const cancel of this.cancels.values()) cancel();
    this.cancels.clear();
  }

  // ---- state

  private toTitle(cause: Extract<NetState, { kind: 'title' }>['cause']): void {
    this.detach(CLOSE_NORMAL);
    this.cancelAll();
    this.leaving = false;
    this.sleepRequested = undefined;
    this.setState({ kind: 'title', cause });
  }

  private setState(state: NetState): void {
    if (JSON.stringify(state) === JSON.stringify(this.current)) return;
    this.current = state;
    this.emit({ type: 'state', state });
  }

  private emit(event: NetEvent): void {
    const epoch = this.epoch;
    for (const listener of [...this.listeners]) {
      // A listener that moved the session on has already announced the newer state to everyone;
      // one that disposed it has ended the announcement.
      if (event.type === 'state' && (event.state !== this.current || epoch !== this.epoch)) return;
      try {
        listener(event);
      } catch (error) {
        this.listenerErrors.push(error);
      }
    }
  }
}
