import type { Catalog, NameFilter } from '@stansworld/characters';
import type { Clock } from '../clock';
import type { Limiters } from '../rateLimit';
import type { Store } from '../store';
import type { AwakeCharacter, RoomListener } from './awake';
import type { RoomConfig } from './config';
import type { Session } from './session';
import type { RoomWorld } from './world';

// What the message handlers may use of the room; the Room class implements it. Handlers are plain
// functions in their own files so each rule sits in one small place.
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

  // Monotonic reading (a high-water mark) and validated wall clock.
  mono(): number;
  wall(): number;

  // Queues BYE(reason), flushes, closes the sink and ends the session.
  bye(session: Session, reason: number): void;
  // Registers a new awake character holding the lowest free slot.
  addAwake(character: Omit<AwakeCharacter, 'slot'>): AwakeCharacter;
  // Saves position and time, queues SLEEP to viewers, sends `farewell` (when a socket is live),
  // closes it, then frees the slot.
  sleep(character: AwakeCharacter, farewell: number | undefined): void;
  // Counts the current event as activity (idle clock and last_active_at).
  markActive(character: AwakeCharacter, mono: number): void;
  // Puts a character to sleep when its grace or its idle time ran out at `mono`.
  sleepIfDue(character: AwakeCharacter, mono: number): void;
}
