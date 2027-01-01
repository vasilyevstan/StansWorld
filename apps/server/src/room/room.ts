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
import { RoomError } from './errors';
import { appearance, rename } from './edits';
import { join } from './join';
import { move, ping, profileRequest } from './play';
import { Session, type SessionHost, type SessionState, type Sink } from './session';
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

// The WorldRoom lifecycle: slots, awake characters and their validators, HELLO/RESUME, sleep and
// wake, checkpoints. It owns no socket and no timer: the net layer feeds it `receive`,
// `disconnected` and `advance(now)`, and it answers through each session's outbox.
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
  private readonly awaiting = new Set<Session>();
  private highMono: number;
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
    this.highMono = 0;
    this.highMono = this.mono();
    this.lastCheckpointMono = this.highMono;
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

  // Where a new character appears: the deterministic 2 to 4 m ring around the capsule (for the
  // HTTP API's SpawnProvider).
  readonly spawnFor = (characterId: number): Spawn => {
    const point = spawnPosition(this.roomWorld.world, this.roomWorld.capsule, characterId);
    return { x: point.x, z: point.z, heading: characterId % 256 };
  };

  // ----- time -----

  mono(): number {
    const t = this.clock.monotonic();
    if (!Number.isFinite(t) || t < 0 || t > MAX_TIME) {
      throw new RoomError('bad_clock', `monotonic clock returned ${t}`);
    }
    if (t > this.highMono) this.highMono = t;
    return this.highMono;
  }

  wall(): number {
    const t = this.clock.now();
    if (!Number.isFinite(t) || t < 0 || t > U48_MAX) {
      throw new RoomError('bad_clock', `wall clock returned ${t}`);
    }
    return t;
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
    const session = new Session(this, sink, id, playerKey(id), this.mono(), this.clock);
    if (this.stopped) {
      this.end(session, ByeReason.restart);
      return session;
    }
    this.awaiting.add(session);
    return session;
  }

  handleFrame(session: Session, frame: unknown): void {
    if (session.state === 'closed') return;
    let messages: ClientMessage[];
    try {
      if (!(frame instanceof Uint8Array))
        throw new ProtocolError('bad_value', 'frame is not bytes');
      messages = decodeClientFrame(frame);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      // Malformed input closes the connection without a reply (plan section 6).
      this.end(session, undefined);
      this.flushAll();
      return;
    }
    for (const message of messages) {
      if ((session.state as SessionState) === 'closed') break;
      this.dispatch(session, message);
    }
    this.flushAll();
  }

  handleDisconnected(session: Session): void {
    this.end(session, undefined, false);
    this.flushAll();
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
        this.markActive(character, this.mono());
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
      throw new RoomError('bad_time', `advance needs a finite time from 0 to 2^53, got ${nowMs}`);
    }
    if (nowMs > this.highMono) this.highMono = nowMs;
    const t = this.mono();
    if (this.stopped) return;

    for (const session of [...this.awaiting]) {
      if (session.state !== 'awaiting') this.awaiting.delete(session);
      else if (t - session.connectedMono >= this.config.helloTimeoutMs)
        this.end(session, undefined);
    }
    for (const character of this.bySlot()) {
      if (character.session && character.validator.check(t) === 'kick') {
        this.sleep(character, ByeReason.kicked);
      }
    }
    for (const character of this.bySlot()) this.sleepIfDue(character, t);
    if (t - this.lastCheckpointMono >= this.config.checkpointMs) {
      this.lastCheckpointMono = t;
      this.checkpoint();
    }
    this.flushAll();
  }

  // Saves and sleeps everything awake, tells every connected client BYE(restart), closes the sinks
  // and refuses later connections with BYE(restart).
  shutdown(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const character of this.bySlot()) this.sleep(character, ByeReason.restart);
    for (const session of [...this.awaiting]) this.end(session, ByeReason.restart);
    this.awaiting.clear();
    this.flushAll();
  }

  // Expired characters were removed from the database (the purge's `onRemoved`): tell the listener.
  // An awake id can never be in the list (the store deletes asleep rows only); if one is, it is
  // reported and kept out of the notification.
  forget(ids: readonly number[]): void {
    if (!Array.isArray(ids) || ids.some((id) => !Number.isInteger(id) || id < 1)) {
      throw new RoomError('bad_argument', 'forget needs an array of character ids');
    }
    const gone = ids.filter((id) => !this.byId.has(id));
    if (gone.length !== ids.length) this.log('room: ignored awake ids in a purge notification');
    if (gone.length > 0) this.listener.onForget?.(gone);
    this.flushAll();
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

  // Order matters: save, queue SLEEP for viewers (the slot is still held), tell the client and
  // close its socket, and only then free the slot.
  sleep(character: AwakeCharacter, farewell: number | undefined): void {
    if (this.byId.get(character.id) !== character) return;
    const session = character.session;
    character.session = undefined;
    character.graceEndsMono = undefined;
    const at = character.validator.authority;
    const saved = this.store.sleepCharacter(character.id, {
      x: dequantise(at.x),
      z: dequantise(at.z),
      heading: at.heading,
    });
    if (!saved) this.log(`room: character ${character.id} was not awake in the database`);
    this.listener.onSleep?.(character);
    if (session) this.end(session, farewell);
    this.slots[character.slot] = undefined;
    this.byId.delete(character.id);
    this.byPlayer.delete(character.playerKey);
  }

  markActive(character: AwakeCharacter, mono: number): void {
    character.lastActivityMono = mono;
    character.lastActiveAt = Math.max(character.lastActiveAt, this.wall());
    character.dirty = true;
  }

  sleepIfDue(character: AwakeCharacter, mono: number): void {
    if (this.byId.get(character.id) !== character) return;
    if (
      character.session === undefined &&
      character.graceEndsMono !== undefined &&
      mono >= character.graceEndsMono
    ) {
      this.sleep(character, undefined);
    } else if (mono - character.lastActivityMono >= this.config.idleSleepMs) {
      this.sleep(character, ByeReason.asleep);
    }
  }

  // ----- internals -----

  private bySlot(): AwakeCharacter[] {
    return this.slots.filter((c): c is AwakeCharacter => c !== undefined);
  }

  // Ends a session. With a reason, BYE goes out first (in the same frame as anything queued). A
  // live session of an awake character starts that character's grace period.
  private end(session: Session, reason: number | undefined, closeSink = true): void {
    if (session.state === 'closed') return;
    if (reason !== undefined) {
      session.queue({ type: 'BYE', reason });
      session.flush();
    }
    session.state = 'closed';
    this.awaiting.delete(session);
    const character = session.character;
    if (character && character.session === session) {
      character.session = undefined;
      character.graceEndsMono = this.mono() + this.config.graceMs;
    }
    if (closeSink) session.closeSink();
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

  private flushAll(): void {
    const sessions: Session[] = [...this.awaiting];
    for (const c of this.bySlot()) if (c.session) sessions.push(c.session);
    for (const session of sessions) {
      if (session.state !== 'closed' && !session.flush()) this.end(session, undefined);
    }
  }
}
