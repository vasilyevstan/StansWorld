import { describeError, RoomError } from './errors';

// A slot is one byte on the wire, so at most 255 characters can be awake at once.
export const MAX_AWAKE_LIMIT = 255;

export interface RoomConfig {
  // Characters awake at once; a wake beyond it gets BYE(full).
  maxAwake: number;
  // No activity for this long and the server puts the character to sleep (plan 5.5).
  idleSleepMs: number;
  // A character whose socket dropped stays awake and standing this long.
  graceMs: number;
  // HELLO or RESUME must arrive within this long of connecting.
  helloTimeoutMs: number;
  // Awake rows that changed are written in one transaction this often.
  checkpointMs: number;
  // Inactive characters are deleted after this long (the wake path refuses an expired one).
  ttlMs: number;
}

export const ROOM_DEFAULTS = {
  maxAwake: 32,
  idleSleepMs: 120_000,
  graceMs: 15_000,
  helloTimeoutMs: 5_000,
  checkpointMs: 5_000,
} as const;

// The most operations one outermost call may run: the one it made plus what sinks and hooks asked
// for meanwhile. It only stops a sink that re-enters the room forever. It bounds executed work per
// outermost call, not the length of the queue: what one callback queues is bounded by that callback,
// and the room cannot defend against a sink that floods inside its own callback. Dropped jobs are
// disposed, never just cleared, and a connect made while they are disposed is a dead handle.
export const MAX_CHAINED_OPERATIONS = 1000;

// Delivery passes one flush may take: a sink that keeps closing sessions from its own callbacks
// cannot hold the flush forever. A terminal session still pending after the last pass is closed by
// the next operation's flush.
export const MAX_SETTLE_PASSES = 100;
function positive(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RoomError(
      'bad_config',
      `${name} must be a positive number, got ${describeError(value)}`,
    );
  }
  return value;
}

export function resolveRoomConfig(
  ttlMs: number,
  overrides: Partial<Omit<RoomConfig, 'ttlMs'>> = {},
): RoomConfig {
  const merged = { ...ROOM_DEFAULTS, ...overrides };
  if (
    !Number.isInteger(merged.maxAwake) ||
    merged.maxAwake < 1 ||
    merged.maxAwake > MAX_AWAKE_LIMIT
  ) {
    throw new RoomError(
      'bad_config',
      `maxAwake must be an integer from 1 to ${MAX_AWAKE_LIMIT}, got ${describeError(merged.maxAwake)}`,
    );
  }
  return {
    maxAwake: merged.maxAwake,
    idleSleepMs: positive('idleSleepMs', merged.idleSleepMs),
    graceMs: positive('graceMs', merged.graceMs),
    helloTimeoutMs: positive('helloTimeoutMs', merged.helloTimeoutMs),
    checkpointMs: positive('checkpointMs', merged.checkpointMs),
    ttlMs: positive('ttlMs', ttlMs),
  };
}
