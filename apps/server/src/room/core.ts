import type { Catalog, NameFilter } from '@stansworld/characters';
import type { Clock } from '../clock';
import type { Limiters } from '../rateLimit';
import type { Store } from '../store';
import type { AwakeCharacter, RoomListener } from './awake';
import type { RoomConfig } from './config';
import type { Session } from './session';
import type { RoomWorld } from './world';

// What the message handlers may use of the room. The Room builds a private, frozen object of this
// shape from closures; the class itself does not implement it, so none of these helpers is a public
// member. Handlers are plain functions in their own files so each rule sits in one small place.
export interface RoomCore {
  readonly store: Store;
  readonly clock: Clock;
  readonly config: RoomConfig;
  readonly roomWorld: RoomWorld;
  readonly catalog: Catalog;
  readonly nameFilter: NameFilter;
  readonly limiters: Limiters;
  readonly listener: RoomListener;
  readonly log: (message: string) => void;
  readonly awakeById: ReadonlyMap<number, AwakeCharacter>;
  readonly awakeByPlayer: ReadonlyMap<string, AwakeCharacter>;

  // The current operation's one clock sample: monotonic (clamped to a high-water mark) and wall.
  mono(): number;
  wall(): number;

  // Ends the session with BYE(reason): queued now, delivered, then the sink is closed.
  bye(session: Session, reason: number): void;
  // Registers a new awake character holding the lowest free slot.
  addAwake(character: Omit<AwakeCharacter, 'slot'>): AwakeCharacter;
  // Saves position and time, queues SLEEP to viewers, ends the live session with `farewell`, then
  // frees the slot. The sinks are called later, after the whole operation.
  sleep(character: AwakeCharacter, farewell: number | undefined, persist?: boolean): void;
  // Counts the current event as activity (idle clock and last_active_at).
  markActive(character: AwakeCharacter, mono: number): void;
  // An accepted MOVE, changed or repeated: presence's idle clock and cell follow it. Guarded.
  moveAccepted(character: AwakeCharacter): void;
  // Puts a character to sleep when its one applicable deadline (grace without a socket, else idle)
  // has passed at the current sample.
  sleepIfDue(character: AwakeCharacter): void;
}
