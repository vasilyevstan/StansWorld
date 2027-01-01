import { createNameFilter, type Catalog, type NameFilter } from '@stansworld/characters';
import {
  ByeReason,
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
import { resolveRoomConfig, type RoomConfig } from './config';
import type { RoomCore } from './core';
import { ClockError, RoomError } from './errors';
import { appearance, rename } from './edits';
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

const MAX_TIME = Number.MAX_SAFE_INTEGER;
const MAX_FORGET_ID = 268435455;
const MAX_SETTLE_PASSES = 100;

// The one clock reading an operation works with: wall time (an integer below 2^48) for everything
// persisted or sent, monotonic time (finite, never below an earlier sample) for every timer.
interface Sample {
  wall: number;
  mono: number;
}

type Op = () => void;

// The WorldRoom lifecycle: slots, awake characters and their validators, HELLO/RESUME, sleep and
// wake, checkpoints. It owns no socket and no timer: the net layer feeds it `receive`,
// `disconnected` and `advance(now)`, and it answers through each session's outbox.
//
// Commit, then notify: an operation first finishes every state change (database, maps, slots,
// sessions marked terminal), then `drain` calls the sinks, in connect order. A sink that calls back
// into the room has that call queued and run after the delivery, so transitions never nest.
export class Room implements RoomCore, SessionHost {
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
  private readonly deferred: Op[] = [];
  private busy = false;
  private highMono = 0;
  private cur: Sample;
  private lastCheckpointMono: number;
  private stopped = false;

  constructor(options: RoomOptions) {
    this.store = options.store;
    this.clock = options.clock;
    this.catalog = options.catalog;
    this.config = resolveRoomConfig(options.ttlMs, options.config);
    this.roomWorld = createRoomWorld(options.world, options.capsule);
    this.nameFilter = options.nameFilter ?? createNameFilter();
    this.limiters = options.limiters ?? createLimiters(options.clock);
    this.listener = options.listener ?? {};
    this.log = options.log ?? console.log;
    this.slots = new Array<AwakeCharacter | undefined>(this.config.maxAwake).fill(undefined);
    this.cur = this.sample();
    this.lastCheckpointMono = this.cur.mono;
    const { worldSeed, worldEpochMs } = this.store;
    if (!Number.isInteger(worldSeed) || worldSeed < 0 || worldSeed > 0xffffffff) {
      throw new RoomError('bad_config', `world seed ${worldSeed} is not a u32`);
    }
    if (!Number.isInteger(worldEpochMs) || worldEpochMs < 0 || worldEpochMs > U48_MAX) {
      throw new RoomError('bad_config', `world epoch ${worldEpochMs} is not a u48`);
    }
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

  // The clock policy: one validated sample per operation. A reading no clock may produce throws
  // ClockError before anything was touched. A monotonic reading below an earlier one is clamped to
  // the high-water mark; wall time may go backwards (last_active_at never does).
  private sample(nowMs?: number): Sample {
    const wall = this.clock.now();
    if (!Number.isInteger(wall) || wall < 0 || wall > U48_MAX) {
      throw new ClockError(`wall clock returned ${wall}, not a whole number of ms below 2^48`);
    }
    const reading = this.clock.monotonic();
    if (!Number.isFinite(reading) || reading < 0 || reading > MAX_TIME) {
      throw new ClockError(`monotonic clock returned ${reading}, not a finite time`);
    }
    const mono = Math.max(this.highMono, reading, nowMs ?? 0);
    this.highMono = mono;
    return { wall, mono };
  }

  // For `disconnected` and `shutdown`, which must not lose work: the last good sample on a bad clock.
  private trySample(): Sample {
    try {
      return this.sample();
    } catch (error) {
      if (!(error instanceof ClockError)) throw error;
      this.log(`room: ${error.message}; using the last good reading`);
      return this.cur;
    }
  }

  // The current operation's sample (RoomCore).
  mono(): number {
    return this.cur.mono;
  }

  wall(): number {
    return this.cur.wall;
  }

  // ----- running operations -----

  // Runs `op` now, or after the delivery in progress when called re-entrantly; then delivers.
  private run(op: Op): void {
    if (this.busy) {
      this.deferred.push(op);
      return;
    }
    this.busy = true;
    let failure: { error: unknown } | undefined;
    try {
      op();
    } catch (error) {
      failure = { error };
    }
    try {
      this.drain();
    } finally {
      this.busy = false;
    }
    if (failure) throw failure.error;
  }

  // Delivers every outbox, then runs what sinks asked for meanwhile, until nothing is left.
  private drain(): void {
    for (let round = 0; round < 1000; round++) {
      this.deliverAll();
      const next = this.deferred.shift();
      if (!next) return;
      try {
        next();
      } catch (error) {
        this.log(`room: a queued operation failed: ${String(error)}`);
      }
    }
    this.deferred.length = 0;
    this.log('room: too many chained operations; dropped the rest');
  }

  // The only place sinks are called. A sink that throws is a socket that is gone.
  private deliverAll(): void {
    for (let pass = 0; pass < MAX_SETTLE_PASSES; pass++) {
      let any = false;
      for (const session of [...this.sessions]) {
        if (!session.pending) continue;
        any = true;
        if (!session.deliver()) this.end(session, undefined, 'quiet');
        if (session.state === 'closed' && !session.pending) this.sessions.delete(session);
      }
      if (!any) return;
    }
  }

  // ----- connections -----

  connect(playerId: Uint8Array, sink: Sink): Session {
    if (!(playerId instanceof Uint8Array) || playerId.length !== 32) {
      throw new RoomError('bad_argument', 'playerId must be the 32-byte identity hash');
    }
    if (typeof sink?.send !== 'function' || typeof sink.close !== 'function') {
      throw new RoomError('bad_argument', 'sink needs send and close');
    }
    const sampled = this.sample();
    if (!this.busy) this.cur = sampled;
    const id = Uint8Array.from(playerId);
    const session = new Session(this, sink, id, playerKey(id), sampled.mono, this.clock);
    this.sessions.add(session);
    if (this.stopped) this.end(session, ByeReason.restart);
    this.run(() => undefined);
    return session;
  }

  handleFrame(session: Session, frame: unknown): void {
    const early = this.busy ? undefined : this.sample();
    this.run(() => {
      this.cur = early ?? this.trySample();
      this.frame(session, frame);
    });
  }

  private frame(session: Session, frame: unknown): void {
    if (session.state === 'closed' || this.applyDue(session)) return;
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
    for (const message of messages) {
      if ((session.state as SessionState) === 'closed') break;
      this.dispatch(session, message);
    }
  }

  handleDisconnected(session: Session): void {
    this.run(() => {
      this.cur = this.trySample();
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
    return this.cur.mono - session.connectedMono >= this.config.helloTimeoutMs;
  }

  // Which sleep deadline, if any, has passed: with no socket only the grace end counts; with a
  // socket attached only the idle time (measured from the last activity, kept across a takeover).
  private dueKind(character: AwakeCharacter): 'grace' | 'idle' | undefined {
    if (character.session === undefined) {
      return character.graceEndsMono !== undefined && this.cur.mono >= character.graceEndsMono
        ? 'grace'
        : undefined;
    }
    return this.cur.mono - character.lastActivityMono >= this.config.idleSleepMs
      ? 'idle'
      : undefined;
  }

  private dispatch(session: Session, message: ClientMessage): void {
    if (session.state === 'awaiting') {
      if (message.type === 'HELLO') join(this, session, message, 'hello');
      else if (message.type === 'RESUME') join(this, session, message, 'resume');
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
        move(this, session, character, message);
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
        appearance(this, session, character, message);
        break;
      case 'RENAME':
        rename(this, session, character, message);
        break;
      case 'PROFILE_REQ':
        profileRequest(this, session, message);
        break;
      case 'PING':
        ping(this, session, message.t);
        break;
    }
  }

  // ----- the clock-driven checks -----

  // Runs every time-based rule for `nowMs`, the net layer's monotonic reading, in this fixed
  // order: (1) sessions that missed the HELLO deadline, (2) characters out of sync for 5 s,
  // (3) characters whose grace or idle time ran out, (4) the checkpoint. A reading below an
  // earlier one is treated as no time passing.
  advance(nowMs: number): void {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0 || nowMs > MAX_TIME) {
      throw new ClockError(`advance needs a finite time from 0 to 2^53, got ${String(nowMs)}`);
    }
    const early = this.busy ? undefined : this.sample(nowMs);
    this.run(() => {
      const sampled = early ?? this.sample(nowMs);
      this.cur = sampled;
      if (this.stopped) return;
      const t = sampled.mono;
      for (const session of [...this.sessions]) {
        if (session.state === 'awaiting' && this.helloDue(session)) this.end(session, undefined);
      }
      for (const character of this.bySlot()) {
        if (character.session && character.validator.check(t) === 'kick') {
          this.sleep(character, ByeReason.kicked);
        }
      }
      for (const character of this.bySlot()) this.sleepIfDue(character);
      if (t - this.lastCheckpointMono >= this.config.checkpointMs) {
        this.lastCheckpointMono = t;
        this.checkpoint();
      }
    });
  }

  // Saves and sleeps everything awake, tells every connected client BYE(restart), closes the sinks
  // and refuses later connections with BYE(restart). Never throws on a bad clock.
  shutdown(): void {
    this.run(() => {
      if (this.stopped) return;
      this.cur = this.trySample();
      this.stopped = true;
      for (const character of this.bySlot()) this.sleep(character, ByeReason.restart);
      for (const session of [...this.sessions]) {
        if (session.state === 'awaiting') this.end(session, ByeReason.restart);
      }
    });
  }

  // Expired characters were removed from the database (the purge's `onRemoved`): tell the listener.
  // An awake id can never be in the list (the store deletes asleep rows only); if one is, it is
  // reported and kept out of the notification.
  forget(ids: readonly number[]): void {
    if (!Array.isArray(ids)) throw new RangeError('forget needs an array of character ids');
    for (const id of ids) {
      if (!Number.isInteger(id) || id < 1 || id > MAX_FORGET_ID) {
        throw new RangeError(
          `character id ${String(id)} is not an integer from 1 to ${MAX_FORGET_ID}`,
        );
      }
    }
    this.run(() => {
      const gone = ids.filter((id) => !this.byId.has(id));
      if (gone.length !== ids.length) this.log('room: ignored awake ids in a purge notification');
      if (gone.length > 0) this.listener.onForget?.(gone);
    });
  }

  // ----- RoomCore -----

  bye(session: Session, reason: number): void {
    this.end(session, reason);
  }

  addAwake(character: Omit<AwakeCharacter, 'slot'>): AwakeCharacter {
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
  sleep(character: AwakeCharacter, farewell: number | undefined, persist = true): void {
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

  markActive(character: AwakeCharacter, mono: number): void {
    character.lastActivityMono = mono;
    character.lastActiveAt = Math.max(character.lastActiveAt, this.cur.wall);
    character.dirty = true;
  }

  // Puts a character to sleep when its one applicable deadline has passed at the current sample.
  sleepIfDue(character: AwakeCharacter): void {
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
    session.terminate(exit, reason === undefined ? undefined : { type: 'BYE', reason });
    const character = session.character;
    if (character && character.session === session) {
      character.session = undefined;
      character.graceEndsMono = this.cur.mono + this.config.graceMs;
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
      this.log(`room: checkpoint failed: ${String(error)}`);
    }
  }
}
