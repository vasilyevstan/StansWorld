// Protocol-level constants shared by the server, the client and the bot harness.

export const TICK_RATE_HZ = 10;
export const TICK_MS = 1000 / TICK_RATE_HZ;

export const CLIENT_FRAME_MAX_BYTES = 256;
// The largest WebSocket payload the bandwidth model covers (16-bit extended length).
export const SERVER_FRAME_MAX_BYTES = 0xffff;

export const APPEARANCE_BYTES = 24;
export const APPEARANCE_RESERVED_FROM = 19;

// PROFILE names are at least 2 bytes; a RENAME may be any complete 0 to 32 bytes, because the
// 2-code-point minimum belongs to the shared name validator (answered with REJECT(name)).
export const NAME_WIRE_MIN_BYTES = 2;
export const NAME_WIRE_MAX_BYTES = 32;
export const RENAME_MIN_BYTES = 0;
export const RENAME_MAX_BYTES = NAME_WIRE_MAX_BYTES;

// Sleepers listed per AOI cell, hard for everyone.
export const CELL_SLEEPER_CAP = 48;
export const PROFILE_REQ_MAX = 48;

export const VARINT_MAX = 0xfffffff;
export const U48_MAX = 2 ** 48 - 1;

export const RESERVED_OPCODE_MIN = 240;

export const Motion = {
  idle: 0,
  walk: 1,
  run: 2,
  wade: 3,
  jump: 4,
  fall: 5,
  lie: 6,
} as const;
export const STATE_MOTION_MASK = 0b111;
export const MOTION_MAX = Motion.lie;

export const ByeReason = {
  asleep: 0,
  busy: 1,
  full: 2,
  restart: 3,
  version: 4,
  unavailable: 5,
  kicked: 6,
} as const;
export const BYE_REASON_MAX = ByeReason.kicked;

export const ForgetReason = { woke: 0, expired: 1, deleted: 2 } as const;
export const FORGET_REASON_MAX = ForgetReason.deleted;

export const RejectReason = { name: 0, catalog: 1, rate: 2 } as const;
export const REJECT_REASON_MAX = RejectReason.rate;

// v1 sends only "left your area of interest".
export const LeaveReason = { aoi: 0 } as const;

export interface RateLimit {
  perSecond: number;
  burst: number;
}

export const RATE_LIMITS = {
  move: { perSecond: 20, burst: 40 },
  appearance: { perSecond: 4, burst: 4 },
  profileReq: { perSecond: 4, burst: 4 },
} as const satisfies Record<string, RateLimit>;
export const RENAME_INTERVAL_MS = 10_000;
