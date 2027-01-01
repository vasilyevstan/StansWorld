// Client-side numbers of the session and interpolation rules (plan sections 5.5, 6 and 8.1).

// Keep-alive: ACTIVE (real input in the interval) or HEARTBEAT every 20 s; PING every 60 s.
export const ACTIVITY_INTERVAL_MS = 20_000;
export const PING_INTERVAL_MS = 60_000;
// A tab hidden this long asks the server to put the character to sleep.
export const HIDDEN_SLEEP_MS = 60_000;

// The server keeps a dropped character awake for 15 s; RESUME is tried only inside that window.
export const GRACE_MS = 15_000;

// The four timings a build for tests may shorten (see NetDeps.timings); the defaults are the
// constants above.
export interface NetTimings {
  activityMs: number;
  pingMs: number;
  hiddenSleepMs: number;
  graceMs: number;
}

export const DEFAULT_TIMINGS: Readonly<NetTimings> = {
  activityMs: ACTIVITY_INTERVAL_MS,
  pingMs: PING_INTERVAL_MS,
  hiddenSleepMs: HIDDEN_SLEEP_MS,
  graceMs: GRACE_MS,
};
export const RESUME_RETRY_MS = 1_000;
// A socket that has not produced WELCOME (or a BYE) by then is abandoned.
export const LOADING_TIMEOUT_MS = 10_000;

// Close codes a browser accepts (1000 or 3000 to 4999; 1001 and 1002 throw there). The server
// only logs them.
export const CLOSE_NORMAL = 1000;
export const CLOSE_FAULT = 4002;
export const CLOSE_LOAD_TIMEOUT = 4008;

// Remote players are drawn this far in the past, extrapolated at most this long, and snapped when
// the drawn position is further than SNAP_DISTANCE_M from where it should be.
export const RENDER_DELAY_MS = 120;
export const EXTRAPOLATE_MAX_MS = 300;
export const SNAP_DISTANCE_M = 2;
// Extrapolation never assumes more than the fastest legal speed (run 5 m/s x 1.2 refill).
export const MAX_EXTRAPOLATION_SPEED_MPS = 6;
// Time constant of the exponential approach of the drawn position to its target.
export const BLEND_TAU_MS = 60;
export const MAX_SNAPSHOTS = 16;

// MOVE: at most 10 Hz.
export const MOVE_INTERVAL_MS = 100;

// Profiles are requested only for what is drawn.
export const DRAWN_SLEEPERS = 40;
export const AWAKE_DRAW_RANGE_M = 192;
export const PROFILE_REQ_PER_SECOND = 4;
export const PROFILE_WINDOW_MS = 1_000;
export const PROFILE_IN_FLIGHT_MS = 5_000;

// Clock sync keeps this many of the latest samples and trusts the one with the smallest round trip.
export const CLOCK_SAMPLES = 8;
