import {
  archetypePreset,
  encodeAppearance,
  loadCatalog,
  type Appearance,
} from '@stansworld/characters';
import {
  decodeServerFrame,
  encodeClientFrame,
  quantise,
  PROTOCOL_VERSION,
  type ClientMessage,
  type ServerMessage,
} from '@stansworld/protocol';
import { createTestWorld } from '@stansworld/world';
import { TestClock } from '../clock';
import { INACTIVE_TTL_MS } from '../expiry';
import { openStore, type CharacterRow, type Store } from '../store';
import { makeTempDir, type TempDir } from '../testing';
import { Room, type RoomOptions } from './room';
import type { Session, Sink } from './session';

// Test support for the room: a sink that decodes what the room sends with the real codec, and a
// fixture with a real SQLite file and an injected clock. Not used by production code.

export const catalog = loadCatalog();

const WORLD_TYPES: ReadonlySet<string> = new Set(['CELL', 'ENTER', 'LEAVE', 'UPDATE', 'SLEEP']);

export class RecordingSink implements Sink {
  // Every decoded message except the world stream, in order, and every frame's size. The world
  // stream (CELL, ENTER, LEAVE, UPDATE and the server's SLEEP) is what interest management sends
  // and would bury what the older tests look at; it is kept in `world` (`cells` is its CELL part),
  // and `all` holds everything in order.
  readonly messages: ServerMessage[] = [];
  readonly world: ServerMessage[] = [];
  readonly all: ServerMessage[] = [];
  readonly frames: number[] = [];
  get cells(): ServerMessage[] {
    return this.world.filter((m) => m.type === 'CELL');
  }
  // `all` without what awake players cause (ENTER, LEAVE, UPDATE, SLEEP): the sleeper stream.
  get sleeperStream(): ServerMessage[] {
    return this.all.filter((m) => !['ENTER', 'LEAVE', 'UPDATE', 'SLEEP'].includes(m.type));
  }
  // 'send' and 'close' in the order they happened.
  readonly events: string[] = [];
  closed = 0;
  // Runs inside `send`, before the message is recorded: lets a test look at the database at the
  // moment a frame leaves.
  onSend: ((messages: ServerMessage[]) => void) | undefined;
  // Runs inside `close`, like `onSend`.
  onClose: (() => void) | undefined;
  throwOnSend: boolean | Error = false;
  throwOnClose: boolean | Error = false;

  send(frame: Uint8Array): void {
    if (this.throwOnSend)
      throw this.throwOnSend instanceof Error ? this.throwOnSend : new Error('socket is gone');
    const decoded = decodeServerFrame(frame);
    this.onSend?.(decoded);
    this.frames.push(frame.length);
    for (const m of decoded) {
      this.all.push(m);
      (WORLD_TYPES.has(m.type) ? this.world : this.messages).push(m);
    }
    this.events.push('send');
  }

  close(): void {
    this.closed += 1;
    this.events.push('close');
    this.onClose?.();
    if (this.throwOnClose)
      throw this.throwOnClose instanceof Error ? this.throwOnClose : new Error('already closed');
  }

  types(): string[] {
    return this.messages.map((m) => m.type);
  }

  allTypes(): string[] {
    return this.all.map((m) => m.type);
  }

  // Forgets what was recorded so far.
  clear(): void {
    this.messages.length = 0;
    this.world.length = 0;
    this.all.length = 0;
    this.frames.length = 0;
    this.events.length = 0;
  }

  last<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }> {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.type === type) return m as Extract<ServerMessage, { type: T }>;
    }
    throw new Error(`no ${type} was sent; got ${this.types().join(',') || 'nothing'}`);
  }
}

export const frame = (...messages: ClientMessage[]): Uint8Array => encodeClientFrame(messages);
export const hello = (characterId: number, version = PROTOCOL_VERSION): Uint8Array =>
  frame({ type: 'HELLO', version, characterId });
export const resume = (characterId: number, version = PROTOCOL_VERSION): Uint8Array =>
  frame({ type: 'RESUME', version, characterId });
export const moveTo = (x: number, z: number, heading = 0, state = 1): Uint8Array =>
  frame({ type: 'MOVE', x: quantise(x), z: quantise(z), heading, state });

export const playerBytes = (n: number): Uint8Array => new Uint8Array(32).fill(n);

export function lookOf(n: number): Appearance {
  const look = archetypePreset(catalog, 1, 'male');
  return { ...look, hairColour: catalog.hairColours[n % catalog.hairColours.length].id };
}
export const lookBytes = (n: number): Uint8Array => encodeAppearance(lookOf(n));

export interface Fixture {
  clock: TestClock;
  store: Store;
  room: Room;
  tmp: TempDir;
  logs: string[];
  // Creates a player (when new) and a sleeping character at (x, z).
  character(player: number, name: string, x?: number, z?: number, heading?: number): CharacterRow;
  // A connected, recording session.
  connect(player: number): { session: Session; sink: RecordingSink };
  // Connects, sends HELLO and returns the recorded session.
  join(player: number, characterId: number): { session: Session; sink: RecordingSink };
  reopen(): void;
  close(): void;
}

export interface FixtureOptions {
  ttlMs?: number;
  room?: Partial<Omit<RoomOptions, 'store' | 'clock' | 'catalog' | 'world' | 'capsule'>>;
  variant?: 'a' | 'b';
}

export function makeFixture(options: FixtureOptions = {}): Fixture {
  const ttlMs = options.ttlMs ?? INACTIVE_TTL_MS;
  const tmp = makeTempDir('room-');
  const clock = new TestClock();
  const logs: string[] = [];
  const world = createTestWorld(options.variant ?? 'a');
  const build = (): { store: Store; room: Room } => {
    const store = openStore(tmp.file('stansworld.sqlite'), {
      clock,
      ttlMs,
      log: (m) => logs.push(m),
    });
    const room = new Room({
      store,
      clock,
      catalog,
      world,
      capsule: world.capsule,
      ttlMs,
      log: (m) => logs.push(m),
      ...options.room,
    });
    return { store, room };
  };
  const { store, room } = build();
  const fixture: Fixture = {
    clock,
    store,
    room,
    tmp,
    logs,
    character(player, name, x = 150, z = 300, heading = 0) {
      const id = playerBytes(player);
      if (!fixture.store.getPlayer(id)) fixture.store.createPlayer(id);
      return fixture.store.createCharacter({
        playerId: id,
        name,
        appearance: lookBytes(1),
        spawn: () => ({ x, z, heading }),
      });
    },
    connect(player) {
      const sink = new RecordingSink();
      return { session: fixture.room.connect(playerBytes(player), sink), sink };
    },
    join(player, characterId) {
      const c = fixture.connect(player);
      c.session.receive(hello(characterId));
      return c;
    },
    reopen() {
      fixture.store.close();
      const next = build();
      fixture.store = next.store;
      fixture.room = next.room;
    },
    close() {
      fixture.room.shutdown();
      const leaked = leaks(fixture.room);
      fixture.store.close();
      tmp.remove();
      if (leaked) throw new Error(`the room leaked after shutdown: ${leaked}`);
    },
  };
  return fixture;
}

// Counts the real invocations of `room.refreshSleeper` at the room boundary, whatever the caller
// keeps for itself, so a harness can prove its random steps reached the method.
export function spyRefreshSleeper(room: Room, onCall: (id: number) => void): void {
  const real = room.refreshSleeper.bind(room);
  room.refreshSleeper = (id) => {
    onCall(id);
    real(id);
  };
}

// How many sleepers the room's interest index holds. The index is private, so this is the one
// place that reads it (tests only).
export function sleeperIndexSize(room: Room): number {
  return (room as unknown as { interest: { sleeperCount: number } }).interest.sleeperCount;
}

// What a room still holds after `shutdown()`: must be nothing. Every fixture is checked on close,
// so every test that uses the kit is also a leak test.
export function leaks(room: Room): string | undefined {
  const found: string[] = [];
  if (room.registeredSessions.size > 0) found.push(`${room.registeredSessions.size} sessions`);
  if (room.awakeById.size > 0 || room.awakeByPlayer.size > 0) found.push('awake records');
  for (let slot = 0; slot < room.config.maxAwake; slot++) {
    if (room.slotOccupant(slot)) found.push(`slot ${slot}`);
  }
  return found.length > 0 ? found.join(', ') : undefined;
}

// The oracle for "no stale work": after an outermost public call (returned or thrown) nothing may
// wait in the queue. Throws a message naming the count, so a harness reports it as a violation.
export function expectQuiet(room: Room): void {
  if (room.pendingOperations !== 0) {
    throw new Error(`${room.pendingOperations} operations are still queued after the call`);
  }
}
