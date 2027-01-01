import { createNameFilter, type Catalog, type NameFilter } from '@stansworld/characters';
import {
  ByeReason,
  ForgetReason,
  ProtocolError,
  U48_MAX,
  decodeClientFrame,
  dequantise,
  type ClientMessage,
} from '@stansworld/protocol';
import { spawnPosition, type Point, type WorldFiles } from '@stansworld/world';
import type { Clock } from '../clock';
import { createLimiters, type Limiters } from '../rateLimit';
import { playerKey } from '../identity';
import type { Spawn, Store } from '../store';
import type { AwakeCharacter, RoomListener } from './awake';
import {
  resolveRoomConfig,
  MAX_CHAINED_OPERATIONS,
  MAX_SETTLE_PASSES,
  type RoomConfig,
} from './config';
import type { RoomCore } from './core';
import { ClockError, describeError, RoomError } from './errors';
import { appearance, rename } from './edits';
import { Interest } from './interest';
import { Presence } from './presence';
import { createProfileBuilder } from './profiles';
import { join } from './join';
import { move, ping, profileRequest } from './play';
import {
  Session,
  type SessionExit,
  type SessionHost,
  type SessionState,
  type Sink,
} from './session';
import { createRoomWorld, type RoomWorld } from './world';

export interface RoomOptions {
  store: Store;
  clock: Clock;
  catalog: Catalog;
  // The three world files; the room parses them and derives the worldHash WELCOME carries.
  world: WorldFiles;
  // The landing capsule new characters appear around.
  capsule: Point;
  // The inactivity TTL the store and the purge use.
  ttlMs: number;
  config?: Partial<Omit<RoomConfig, 'ttlMs'>>;
  nameFilter?: NameFilter;
  // Shared with the HTTP API so both draw on the same per-player buckets.
  limiters?: Limiters;
  listener?: RoomListener;
  log?: (message: string) => void;
}

const MONO_MAX = Number.MAX_SAFE_INTEGER;
const MAX_FORGET_ID = 268435455;

// The one clock reading an operation works with, taken once when the public call is made: wall
// time (an integer below 2^48) for everything persisted or sent, monotonic time (finite, at most
// MONO_MAX) for every timer.
interface Sample {
  wall: number;
  mono: number;
}

// A public call waiting its turn. `sample` is undefined for calls that use no clock (forget).
// `dropped` runs instead of `run` when the chain cap discards the job (only connect sets it).
interface Job {
  sample: Sample | undefined;
  run: () => void;
  dropped?: () => void;
}

// Every deadline saturates at the end of the representable clock, so none can lie beyond what any
// accepted sample can reach (at MONO_MAX everything that has a deadline is due).
function deadlineAfter(now: number, span: number): number {
  return Math.min(now + span, MONO_MAX);
}

// The WorldRoom lifecycle: slots, awake characters and their validators, HELLO/RESUME, sleep and
// wake, checkpoints. It owns no socket and no timer: the net layer feeds it `receive`,
// `disconnected` and `advance(now)`, and it answers through each session's outbox.
//
// One queue, one drain loop. Every public call takes its clock sample at once (a bad clock throws
// ClockError to the caller, before anything is queued) and is appended to a FIFO queue; the
// outermost call drains it. Each operation first finishes every state change (database, maps,
// slots, sessions marked terminal), then the sinks are called, in connect order. A sink that calls
// back into the room only appends to the queue, so transitions never nest and run in call order.
export class Room implements SessionHost {
  readonly store: Store;
  readonly clock: Clock;
  readonly config: RoomConfig;
  readonly roomWorld: RoomWorld;
  readonly catalog: Catalog;
  readonly nameFilter: NameFilter;
  readonly limiters: Limiters;
  readonly listener: RoomListener;
  readonly log: (message: string) => void;

  private readonly byId = new Map<number, AwakeCharacter>();
  private readonly byPlayer = new Map<string, AwakeCharacter>();
  private readonly slots: (AwakeCharacter | undefined)[];
  private readonly sessions = new Set<Session>();
  private readonly skippedIds = new Set<number>();
  private readonly queue: Job[] = [];
  private draining = false;
  private disposing = false;
  // Handles this room made: anything else passed to handleFrame or handleDisconnected is ignored
  // without a clock sample.
  private readonly issued = new WeakSet<Session>();
  // What the message handlers may use: a frozen object of closures, so the helpers behind it are
  // not members of the exported class (a foreign handle cannot reach them).
  private readonly core: RoomCore;
  // Which sleepers each client is told about (CELL, CELL_DROP, FORGET); fed by the hooks below.
  private readonly interest: Interest;
  private readonly presence: Presence;
  private readonly profileOf: RoomCore['profileOf'];
  private highMono = 0;
  private cur: Sample;
  private lastGood: Sample;
  private lastCheckpointMono: number;
  private stopped = false;

  constructor(options: RoomOptions) {
    this.store = options.store;
    this.clock = options.clock;
    this.catalog = options.catalog;
    this.config = resolveRoomConfig(options.ttlMs, options.config);
    this.roomWorld = createRoomWorld(options.world, options.capsule);
    this.nameFilter = options.nameFilter ?? createNameFilter();
    this.limiters = options.limiters ?? createLimiters();
    this.listener = this.composeListener(options.listener ?? {});
    const log = options.log ?? console.log;
    // A logger that throws is dropped silently: logging can never affect the room.
    this.log = (message) => {
      try {
        log(message);
      } catch {
        // nothing to report it to
      }
    };
    this.slots = new Array<AwakeCharacter | undefined>(this.config.maxAwake).fill(undefined);
    const first = this.ingress();
    this.cur = first;
    this.lastGood = first;
    this.highMono = first.mono;
    this.lastCheckpointMono = first.mono;
    const { worldSeed, worldEpochMs } = this.store;
    if (!Number.isInteger(worldSeed) || worldSeed < 0 || worldSeed > 0xffffffff) {
      throw new RoomError('bad_config', `world seed ${describeError(worldSeed)} is not a u32`);
    }
    if (!Number.isInteger(worldEpochMs) || worldEpochMs < 0 || worldEpochMs > U48_MAX) {
      throw new RoomError('bad_config', `world epoch ${describeError(worldEpochMs)} is not a u48`);
    }
    this.profileOf = createProfileBuilder(this.catalog, this.log);
    this.interest = new Interest({
      profileOf: this.profileOf,
      store: this.store,
      ttlMs: this.config.ttlMs,
      mono: () => this.cur.mono,
      wall: () => this.cur.wall,
      log: this.log,
    });
    this.presence = new Presence({
      store: this.store,
      mono: () => this.cur.mono,
      wall: () => this.cur.wall,
      log: this.log,
    });
    this.core = Object.freeze<RoomCore>({
      store: this.store,
      clock: this.clock,
      config: this.config,
      roomWorld: this.roomWorld,
      catalog: this.catalog,
      nameFilter: this.nameFilter,
      limiters: this.limiters,
      listener: this.listener,
      log: this.log,
      awakeById: this.byId,
      awakeByPlayer: this.byPlayer,
      mono: () => this.cur.mono,
      wall: () => this.cur.wall,
      bye: (session, reason) => this.end(session, reason),
      addAwake: (character) => this.addAwake(character),
      sleep: (character, farewell, persist) => this.sleep(character, farewell, persist),
      markActive: (character, mono) => this.markActive(character, mono),
      moveAccepted: (character) => {
        try {
          this.presence.moved(character);
        } catch (error) {
          this.log(`room: presence moved failed: ${describeError(error)}`);
        }
      },
      profileOf: this.profileOf,
      knows: (viewer, id) =>
        this.presence.knows(viewer.id, id) || this.interest.knows(viewer.id, id),
      viewersOf: (id) => this.presence.viewersOf(id),
      sleepIfDue: (character) => this.sleepIfDue(character),
    });
  }

  // The room's own interest hooks run first, then the caller's listener; each is guarded, so
  // neither can stop the other or the operation.
  private composeListener(user: RoomListener): RoomListener {
    const own = this.guarded({
      onAttach: (character, session, kind) => this.interest.attach(character, session, kind),
      onMove: (character) => this.interest.moved(character),
      onSleep: (character) => this.interest.slept(character),
      onForget: (ids) => this.interest.forgotten(ids, ForgetReason.expired),
    });
    const presence = this.guarded({
      onAttach: (character, session, kind) => this.presence.attach(character, session, kind),
      onSleep: (character) => this.presence.slept(character),
      onProfile: (character, revision) => this.presence.profile(character, revision),
    });
    const theirs = this.guarded(user);
    return {
      onAttach: (character, session, kind) => {
        own.onAttach?.(character, session, kind);
        presence.onAttach?.(character, session, kind);
        theirs.onAttach?.(character, session, kind);
      },
      onMove: (character) => {
        own.onMove?.(character);
        theirs.onMove?.(character);
      },
      onSleep: (character) => {
        own.onSleep?.(character);
        presence.onSleep?.(character);
        theirs.onSleep?.(character);
      },
      onProfile: (character, revision) => {
        presence.onProfile?.(character, revision);
        theirs.onProfile?.(character, revision);
      },
      onForget: (ids) => {
        own.onForget?.(ids);
        theirs.onForget?.(ids);
      },
    };
  }

  // Observers (listener hooks) can never interrupt a transition or a flush: an error in one is
  // logged and swallowed.
  private guarded(listener: RoomListener): RoomListener {
    const wrapped: Record<string, unknown> = {};
    for (const name of ['onAttach', 'onMove', 'onSleep', 'onProfile', 'onForget'] as const) {
      const hook = listener[name] as ((...args: unknown[]) => void) | undefined;
      if (!hook) continue;
      wrapped[name] = (...args: unknown[]) => {
        try {
          hook.apply(listener, args);
        } catch (error) {
          this.log(`room: listener ${name} failed: ${describeError(error)}`);
        }
      };
    }
    return wrapped as RoomListener;
  }

  get worldHash(): number {
    return this.roomWorld.worldHash;
  }

  get awakeById(): ReadonlyMap<number, AwakeCharacter> {
    return this.byId;
  }

  get awakeByPlayer(): ReadonlyMap<string, AwakeCharacter> {
    return this.byPlayer;
  }

  // Operations waiting in the queue; zero whenever the room is quiet.
  get pendingOperations(): number {
    return this.queue.length;
  }

  get awakeCount(): number {
    return this.byId.size;
  }

  // Sessions the room still tracks (introspection for tests: none may outlive its last output).
  get registeredSessions(): ReadonlySet<Session> {
    return this.sessions;
  }

  // Who physically holds a slot (the id and player maps can be read through awakeById/ByPlayer).
  slotOccupant(slot: number): AwakeCharacter | undefined {
    return Number.isInteger(slot) ? this.slots[slot] : undefined;
  }

  // Where a new character appears: the deterministic 2 to 4 m ring around the capsule (for the
  // HTTP API's SpawnProvider).
  readonly spawnFor = (characterId: number): Spawn => {
    const point = spawnPosition(this.roomWorld.world, this.roomWorld.capsule, characterId);
    return { x: point.x, z: point.z, heading: characterId % 256 };
  };

  // ----- time -----

  // The clock policy: one validated sample per public call, taken when the call is made. A reading
  // no clock may produce throws ClockError before anything was queued or touched. `nowMs` (advance)
  // can only raise the monotonic reading. The high-water mark is applied when the operation runs.
  private ingress(nowMs?: number): Sample {
    const wall = this.clock.now();
    if (!Number.isInteger(wall) || wall < 0 || wall > U48_MAX) {
      throw new ClockError(
        `wall clock returned ${describeError(wall)}, not a whole number of ms below 2^48`,
      );
    }
    const reading = this.clock.monotonic();
    if (!Number.isFinite(reading) || reading < 0 || reading > MONO_MAX) {
      throw new ClockError(`monotonic clock returned ${describeError(reading)}, not a finite time`);
    }
    const sample = { wall, mono: Math.max(reading, nowMs ?? 0) };
    this.lastGood = { wall, mono: reading };
    return sample;
  }

  // For `disconnected` and `shutdown`, which must not lose work: the last good sample on a bad clock.
  private ingressOrLast(): Sample {
    try {
      return this.ingress();
    } catch (error) {
      if (!(error instanceof ClockError)) throw error;
      this.log(`room: ${error.message}; using the last good reading`);
      return this.lastGood;
    }
  }

  // ----- running operations -----

  // Appends a call to the queue; the outermost call drains it. An executed operation is always
  // followed by its delivery. The cap is checked before an operation starts: at the cap the rest of
  // the queue is dropped and the outermost call throws after the last flush. The outermost call
  // rethrows its own operation's error; a queued operation's error is logged.
  private submit(sample: Sample | undefined, run: () => void, dropped?: () => void): void {
    // A call made while the capped queue is disposed is part of the rest the cap drops: its public
    // method validated and sampled it, but it is not queued, so disposal cannot restart itself.
    // (connect never gets here while disposing: it returns a dead handle.)
    if (this.disposing) return;
    this.queue.push({ sample, run, dropped });
    if (this.draining) return;
    this.draining = true;
    let own: { error: unknown } | undefined;
    let fault: { error: unknown } | undefined;
    let capped = false;
    let executed = 0;
    try {
      for (let job = this.queue.shift(); job; job = this.queue.shift()) {
        if (executed >= MAX_CHAINED_OPERATIONS) {
          capped = true;
          this.queue.unshift(job);
          break;
        }
        executed += 1;
        try {
          if (job.sample) {
            const mono = Math.max(job.sample.mono, this.highMono);
            this.highMono = mono;
            this.cur = { wall: job.sample.wall, mono };
          }
          job.run();
        } catch (error) {
          if (executed === 1) own = { error };
          else this.log(`room: a queued operation failed: ${describeError(error)}`);
        } finally {
          this.deliverAll();
        }
      }
    } catch (error) {
      // Only a flush can throw out of the loop (an encoder fault): the queue is disposed below.
      fault = { error };
    }
    // The logger must not run while `draining` is set with no loop to drain: the message waits
    // until the room is quiet, so a call the logger makes is an ordinary new operation.
    // The thrown value is kept raw: printing it runs its toString, which is user code.
    let late: { error: unknown } | undefined;
    try {
      if (this.queue.length > 0) this.disposeQueue();
    } catch (error) {
      if (fault) late = { error };
      else fault = { error };
    } finally {
      this.draining = false;
    }
    if (late) {
      this.log(`room: a second fault while disposing the queue: ${describeError(late.error)}`);
    }
    // An encoder fault wins over the operation's own error and over the cap.
    if (fault) throw fault.error;
    if (own) throw own.error;
    if (capped) {
      this.log(`room: more than ${MAX_CHAINED_OPERATIONS} chained operations; dropped the rest`);
      throw new RoomError(
        'reentry_limit',
        `more than ${MAX_CHAINED_OPERATIONS} chained operations`,
      );
    }
  }

  // The queue is never cleared with a live job in it. Every queued job is taken out and dropped: a
  // dropped connect becomes a terminal session whose sink is closed once (it sent nothing). While
  // this runs a connect made by a close callback is dead at once and nothing else joins the queue.
  private disposeQueue(): void {
    this.disposing = true;
    try {
      for (const job of this.queue.splice(0)) job.dropped?.();
      this.deliverAll();
    } finally {
      this.disposing = false;
    }
  }

  // The only place sinks are called. A sink that throws is a socket that is gone. A session that is
  // terminal and has delivered its last output leaves the registry in the same step. An encoder
  // fault (a programming error) in one session does not stop the others: the first is rethrown
  // after the passes, later ones are logged.
  private deliverAll(): void {
    let fault: { error: unknown } | undefined;
    for (let pass = 0; pass < MAX_SETTLE_PASSES; pass++) {
      let any = false;
      for (const session of [...this.sessions]) {
        try {
          if (session.pending) {
            any = true;
            if (!session.deliver()) this.end(session, undefined, 'quiet');
          }
        } catch (error) {
          if (fault) this.log(`room: a second fault while delivering: ${describeError(error)}`);
          else fault = { error };
        }
        if (session.state === 'closed' && !session.pending) this.sessions.delete(session);
      }
      if (!any) break;
    }
    if (fault) throw fault.error;
  }

  // ----- connections -----

  connect(playerId: Uint8Array, sink: Sink): Session {
    if (!(playerId instanceof Uint8Array) || playerId.length !== 32) {
      throw new RoomError('bad_argument', 'playerId must be the 32-byte identity hash');
    }
    if (typeof sink?.send !== 'function' || typeof sink.close !== 'function') {
      throw new RoomError('bad_argument', 'sink needs send and close');
    }
    const id = Uint8Array.from(playerId);
    const session = new Session(this, sink, id, playerKey(id));
    this.issued.add(session);
    if (this.disposing) {
      session.terminate('quiet');
      this.sessions.add(session);
      return session;
    }
    const at = this.ingress();
    this.submit(
      at,
      () => {
        session.register(this.cur.mono);
        this.sessions.add(session);
        if (this.stopped) this.end(session, ByeReason.restart);
      },
      () => {
        session.terminate('quiet');
        this.sessions.add(session);
      },
    );
    return session;
  }

  handleFrame(session: Session, frame: unknown): void {
    if (!this.issued.has(session) || session.state === 'closed') return;
    const at = this.ingress();
    const bytes = this.draining && frame instanceof Uint8Array ? Uint8Array.from(frame) : frame;
    this.submit(at, () => this.frame(session, bytes));
  }

  private frame(session: Session, frame: unknown): void {
    if (session.state === 'closed') return;
    // A due deadline wins over whatever the frame holds, malformed or not.
    if (this.applyDue(session)) return;
    let messages: ClientMessage[];
    try {
      if (!(frame instanceof Uint8Array))
        throw new ProtocolError('bad_value', 'frame is not bytes');
      messages = decodeClientFrame(frame);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      // Malformed input closes the connection without a reply (plan section 6).
      this.end(session, undefined);
      return;
    }
    // Deadlines are applied before EACH record, with this frame's one sample.
    for (const message of messages) {
      if ((session.state as SessionState) === 'closed' || this.applyDue(session)) break;
      this.dispatch(session, message);
    }
  }

  handleDisconnected(session: Session): void {
    if (!this.issued.has(session) || session.state === 'closed') return;
    const at = this.ingressOrLast();
    this.submit(at, () => {
      const character = session.character;
      if (character && character.session === session && this.dueKind(character) === 'idle') {
        // The idle time was already up: it sleeps now instead of starting a grace period.
        this.end(session, undefined, 'dead');
        this.sleep(character, undefined);
        return;
      }
      this.end(session, undefined, 'dead');
    });
  }

  // Applies the deadlines of this session that are already due at the current sample, with the same
  // predicate `advance` uses. Returns true when the session was closed by one.
  private applyDue(session: Session): boolean {
    if (session.state === 'awaiting' && this.helloDue(session)) {
      this.end(session, undefined);
      return true;
    }
    const character = session.character;
    if (character && character.session === session && this.dueKind(character) === 'idle') {
      this.sleep(character, ByeReason.asleep);
      return true;
    }
    return false;
  }

  private helloDue(session: Session): boolean {
    return this.cur.mono >= deadlineAfter(session.connectedMono, this.config.helloTimeoutMs);
  }

  // Which sleep deadline, if any, has passed: with no socket only the grace end counts; with a
  // socket attached only the idle time (measured from the last activity, kept across a takeover).
  private dueKind(character: AwakeCharacter): 'grace' | 'idle' | undefined {
    if (character.session === undefined) {
      return character.graceEndsMono !== undefined && this.cur.mono >= character.graceEndsMono
        ? 'grace'
        : undefined;
    }
    return this.cur.mono >= deadlineAfter(character.lastActivityMono, this.config.idleSleepMs)
      ? 'idle'
      : undefined;
  }

  private dispatch(session: Session, message: ClientMessage): void {
    if (session.state === 'awaiting') {
      if (message.type === 'HELLO') join(this.core, session, message, 'hello');
      else if (message.type === 'RESUME') join(this.core, session, message, 'resume');
      else this.end(session, undefined);
      return;
    }
    const character = session.character;
    if (!character || character.session !== session) {
      this.end(session, undefined);
      return;
    }
    switch (message.type) {
      case 'HELLO':
      case 'RESUME':
        // A session joins once; a second HELLO or RESUME is a protocol violation.
        this.end(session, undefined);
        break;
      case 'MOVE':
        move(this.core, session, character, message);
        break;
      case 'HEARTBEAT':
        break;
      case 'ACTIVE':
        this.markActive(character, this.cur.mono);
        break;
      case 'SLEEP':
        this.sleep(character, ByeReason.asleep);
        break;
      case 'APPEARANCE':
        appearance(this.core, session, character, message);
        break;
      case 'RENAME':
        rename(this.core, session, character, message);
        break;
      case 'PROFILE_REQ':
        profileRequest(this.core, session, character, message);
        break;
      case 'PING':
        ping(this.core, session, message.t);
        break;
    }
  }

  // ----- the clock-driven checks -----

  // Runs every time-based rule for `nowMs`, the net layer's monotonic reading, in this fixed
  // order: (1) sessions that missed the HELLO deadline, (2) characters out of sync for 5 s,
  // (3) characters whose grace or idle time ran out, (4) the checkpoint. A reading below an
  // earlier one is treated as no time passing.
  advance(nowMs: number): void {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0 || nowMs > MONO_MAX) {
      throw new ClockError(
        `advance needs a finite time from 0 to 2^53, got ${describeError(nowMs)}`,
      );
    }
    const at = this.ingress(nowMs);
    this.submit(at, () => {
      if (this.stopped) return;
      const t = this.cur.mono;
      for (const session of [...this.sessions]) {
        if (session.state === 'awaiting' && this.helloDue(session)) this.end(session, undefined);
      }
      for (const character of this.bySlot()) {
        if (character.session && character.validator.check(t) === 'kick') {
          this.sleep(character, ByeReason.kicked);
        }
      }
      for (const character of this.bySlot()) this.sleepIfDue(character);
      this.interest.tick();
      this.presence.tick();
      if (t - this.lastCheckpointMono >= this.config.checkpointMs) {
        this.lastCheckpointMono = t;
        this.checkpoint();
      }
    });
  }

  // Saves and sleeps everything awake, tells every connected client BYE(restart), closes the sinks
  // and refuses later connections with BYE(restart). Never throws on a bad clock.
  shutdown(): void {
    const at = this.ingressOrLast();
    this.submit(at, () => {
      if (this.stopped) return;
      this.stopped = true;
      for (const character of this.bySlot()) this.sleep(character, ByeReason.restart);
      for (const session of [...this.sessions]) {
        if (session.state === 'awaiting') this.end(session, ByeReason.restart);
      }
    });
  }

  // Expired characters were removed from the database (the purge's `onRemoved`): tell the listener.
  // An awake id can never be in the list (the store deletes asleep rows only); if one is, it is
  // reported and kept out of the notification. The ids are validated and copied at the call. An
  // integer above the wire limit cannot be announced: it is skipped (logged once per id) and the
  // rest of the batch is processed; anything that is not a positive integer is refused.
  forget(ids: readonly number[]): void {
    if (!Array.isArray(ids)) throw new RangeError('forget needs an array of character ids');
    for (const id of ids) {
      if (!Number.isInteger(id) || id < 1) {
        throw new RangeError(
          `character id ${describeError(id)} is not an integer from 1 to ${MAX_FORGET_ID}`,
        );
      }
    }
    const big = ids.filter((id) => id > MAX_FORGET_ID);
    const copy = ids.filter((id) => id <= MAX_FORGET_ID);
    this.submit(undefined, () => {
      // Ids the wire cannot carry leave the interest index silently; their skip is logged (user
      // code) here, inside the operation, so anything the logger calls queues behind the purge.
      this.interest.discard(big);
      for (const id of big) {
        if (this.skippedIds.has(id)) continue;
        this.skippedIds.add(id);
        this.log(`room: purge id ${id} is above ${MAX_FORGET_ID} and cannot be announced; skipped`);
      }
      const gone = copy.filter((id) => !this.byId.has(id));
      if (gone.length !== copy.length) this.log('room: ignored awake ids in a purge notification');
      if (gone.length > 0) this.listener.onForget?.(gone);
    });
  }

  // A sleeper was created, edited or deleted outside the room (the HTTP API): re-read it from the
  // store. Clients that list it hear about a change in their next CELL (after the next `advance`),
  // and about a deleted one at once with FORGET. Takes one clock sample like the other calls.
  refreshSleeper(id: number): void {
    if (!Number.isInteger(id) || id < 1 || id > MAX_FORGET_ID) {
      throw new RangeError(
        `character id ${describeError(id)} is not an integer from 1 to ${MAX_FORGET_ID}`,
      );
    }
    const at = this.ingress();
    this.submit(at, () => this.interest.changed(id));
  }

  // ----- what the core object offers the handlers -----

  private addAwake(character: Omit<AwakeCharacter, 'slot'>): AwakeCharacter {
    const slot = this.slots.indexOf(undefined);
    if (slot < 0) throw new RoomError('bad_argument', 'no free slot');
    const record: AwakeCharacter = { ...character, slot };
    this.slots[slot] = record;
    this.byId.set(record.id, record);
    this.byPlayer.set(record.playerKey, record);
    return record;
  }

  // Order matters: save, queue SLEEP for viewers (the slot is still held), mark the client's
  // session terminal with its farewell, and only then free the slot. No sink is called here; the
  // delivery follows once the whole operation is done. `persist: false` is for a caller that
  // already saved the row in its own transaction (the wake that retires a grace character).
  private sleep(character: AwakeCharacter, farewell: number | undefined, persist = true): void {
    if (this.byId.get(character.id) !== character) return;
    if (persist) {
      const lastActiveAt = Math.max(character.lastActiveAt, this.cur.wall);
      const at = character.validator.authority;
      const saved = this.store.sleepCharacter(character.id, {
        x: dequantise(at.x),
        z: dequantise(at.z),
        heading: at.heading,
        lastActiveAt,
      });
      if (!saved) this.log(`room: character ${character.id} was not awake in the database`);
      character.lastActiveAt = lastActiveAt;
    }
    const session = character.session;
    character.session = undefined;
    character.graceEndsMono = undefined;
    this.listener.onSleep?.(character);
    if (session) {
      session.terminate(
        farewell === undefined ? 'quiet' : 'deliver',
        farewell === undefined ? undefined : { type: 'BYE', reason: farewell },
      );
    }
    this.slots[character.slot] = undefined;
    this.byId.delete(character.id);
    this.byPlayer.delete(character.playerKey);
  }

  private markActive(character: AwakeCharacter, mono: number): void {
    character.lastActivityMono = mono;
    character.lastActiveAt = Math.max(character.lastActiveAt, this.cur.wall);
    character.dirty = true;
  }

  // Puts a character to sleep when its one applicable deadline has passed at the current sample.
  private sleepIfDue(character: AwakeCharacter): void {
    if (this.byId.get(character.id) !== character) return;
    const due = this.dueKind(character);
    if (due === 'grace') this.sleep(character, undefined);
    else if (due === 'idle') this.sleep(character, ByeReason.asleep);
  }

  // ----- internals -----

  private bySlot(): AwakeCharacter[] {
    return this.slots.filter((c): c is AwakeCharacter => c !== undefined);
  }

  // Ends a session: state only. With a reason, BYE goes last in its outbox and is delivered. The
  // character a live session held starts its grace period.
  private end(
    session: Session,
    reason: number | undefined,
    exit: SessionExit = reason === undefined ? 'quiet' : 'deliver',
  ): void {
    if (session.state === 'closed') return;
    const character = session.character;
    session.terminate(exit, reason === undefined ? undefined : { type: 'BYE', reason });
    if (character && character.session === session) {
      character.session = undefined;
      character.graceEndsMono = deadlineAfter(this.cur.mono, this.config.graceMs);
    }
  }

  private checkpoint(): void {
    const rows = this.bySlot()
      .filter((c) => c.dirty)
      .map((c) => {
        const at = c.validator.authority;
        return {
          character: c,
          row: {
            id: c.id,
            x: dequantise(at.x),
            z: dequantise(at.z),
            heading: at.heading,
            lastActiveAt: c.lastActiveAt,
          },
        };
      });
    if (rows.length === 0) return;
    try {
      this.store.checkpointAwake(rows.map((r) => r.row));
      for (const { character } of rows) character.dirty = false;
    } catch (error) {
      // Rows stay dirty and the next advance retries; a failing disk must not stop the room.
      this.log(`room: checkpoint failed: ${describeError(error)}`);
    }
  }
}
