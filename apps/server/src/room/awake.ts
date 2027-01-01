import type { MoveValidator } from '@stansworld/world';
import type { Session } from './session';

// One awake character: the room's record of it while it holds a slot. The authoritative position
// lives in the validator (u16 steps, as on the wire); the database row is written from it.
export interface AwakeCharacter {
  readonly id: number;
  readonly playerId: Uint8Array;
  readonly playerKey: string;
  readonly slot: number;
  validator: MoveValidator;
  // The last accepted motion byte (the state the room broadcasts).
  motion: number;
  // The live socket's session; undefined while the character stands in its grace period.
  session: Session | undefined;
  // Monotonic time the grace ends; set exactly when `session` is undefined.
  graceEndsMono: number | undefined;
  // Monotonic time of the last activity (the idle-sleep clock).
  lastActivityMono: number;
  // Wall-clock last_active_at as the room knows it; never moves backwards while awake.
  lastActiveAt: number;
  // Position, heading or last_active_at changed since the last checkpoint.
  dirty: boolean;
}

// Where later stages attach (plan section 6: AOI cells and broadcasts, 3b). Every hook runs
// synchronously inside the room operation that caused it, in a fixed order, and may queue messages
// on any session's outbox; the room flushes them when the operation ends.
export interface RoomListener {
  // A session now controls the character; WELCOME is already queued (CELL/ENTER follow it).
  // `wake` means the character just left sleep (viewers get ENTER), `takeover` that a new socket
  // adopted an awake character (only that socket needs the resend).
  onAttach?(character: AwakeCharacter, session: Session, kind: 'wake' | 'takeover'): void;
  // An accepted MOVE changed position, heading or motion.
  onMove?(character: AwakeCharacter): void;
  // The character is falling asleep and still holds its slot (queue SLEEP now; the slot is freed
  // right after this returns).
  onSleep?(character: AwakeCharacter): void;
  // An accepted edit changed the name or the look (the revision grew).
  onProfile?(character: AwakeCharacter, revision: number): void;
  // Expired characters left the database (send FORGET(expired) to whoever lists them).
  onForget?(ids: readonly number[]): void;
}
