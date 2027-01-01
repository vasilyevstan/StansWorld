export type RoomErrorCode =
  'bad_argument' | 'bad_config' | 'bad_time' | 'bad_clock' | 'reentry_limit';

// The only error the room API throws for a bad argument, a bad configuration or a clock that
// returns a value no clock may return. Input from a client never reaches it: a bad frame closes
// its session instead.
export class RoomError extends Error {
  readonly code: RoomErrorCode;
  constructor(code: RoomErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'RoomError';
    this.code = code;
  }
}

// A thrown or passed value can be anything, including an object that cannot be turned into text.
// Every message the room builds goes through this, so building a message can never throw.
export function describeError(error: unknown): string {
  try {
    return String(error);
  } catch {
    return 'an error that cannot be printed';
  }
}

// A clock reading no clock may produce (NaN, infinite, negative, fractional wall time, beyond u48).
// Thrown by connect, receive and advance before anything was changed, so the room works again once
// the clock recovers.
export class ClockError extends RangeError {
  constructor(detail: string) {
    super(`bad clock: ${detail}`);
    this.name = 'ClockError';
  }
}
