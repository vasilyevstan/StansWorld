import type { Bot } from './bot';
import type { Meter, Tally } from './meter';

// The bandwidth gates of plan section 6, as pure functions that return their violations (an empty
// list is a pass). A rate gate is two-sided: within 15 % of "Calculated" AND at or below the
// "Budget". The figures are literals copied from the plan's table, never imported from the server.

export interface Band {
  calculated: number;
  budget: number;
}

export const TOLERANCE = 0.15;

export const BANDS = {
  idleUp: { calculated: 0.53, budget: 1 },
  idleDown: { calculated: 0.22, budget: 0.5 },
  movingUp: { calculated: 130, budget: 200 },
  movers20: { calculated: 1470, budget: 2000 },
  movers31: { calculated: 2240, budget: 3000 },
  swarm100: { calculated: 7000, budget: 9000 },
} as const satisfies Record<string, Band>;

export const IDLE_WINDOW_MS = 110_000;
export const STEADY_FROM_MS = 20_000;
export const STEADY_TO_MS = 80_000;
export const RECORD_WINDOW_MS = 10_000;
export const RECORDS_PER_MOVER = { expected: 100, tolerance: 5 } as const;
export const TICK_ADVANCE = { expected: 100, tolerance: 2 } as const;
export const TICK_P99_MS = 5;

export function bandFailures(label: string, measured: number, band: Band): string[] {
  const failures: string[] = [];
  if (!(measured <= band.budget)) {
    failures.push(`${label}: ${measured} is over the budget ${band.budget}`);
  }
  if (!(measured <= band.calculated * (1 + TOLERANCE))) {
    failures.push(`${label}: ${measured} is over calculated ${band.calculated} + 15 %`);
  }
  if (!(measured >= band.calculated * (1 - TOLERANCE))) {
    failures.push(`${label}: ${measured} is under calculated ${band.calculated} - 15 %`);
  }
  return failures;
}

const perSecond = (bytes: number, ms: number): number => (bytes * 1000) / ms;

// Common to every gate: what the bot saw must be a clean session (the codec re-encodes every
// frame to its own length, no CORRECT, no unknown slot, no protocol error).
export function healthFailures(bot: Bot): string[] {
  const failures: string[] = [];
  if (bot.welcomeCount === 0) failures.push('the bot never received a WELCOME');
  if (bot.mismatchedFrames > 0) failures.push(`${bot.mismatchedFrames} frames lost records`);
  if (bot.corrects.length > 0) failures.push(`${bot.corrects.length} CORRECT received`);
  if (bot.world.unknownSlotRecords > 0) failures.push('UPDATE records for unknown slots');
  if (bot.errors.length > 0) failures.push(`errors: ${bot.errors.join('; ')}`);
  return failures;
}

// Idle awake: exact message counts over the first 110 s after WELCOME, and the steady-state rates
// of that cadence over the 60 s from 20 s to 80 s (3 HEARTBEAT and 1 PING up, 1 PONG down).
export function idleFailures(meter: Meter, t0: number): string[] {
  const failures: string[] = [];
  const window = meter.tally(t0, t0 + IDLE_WINDOW_MS);
  const expectUp = { HEARTBEAT: 5, PING: 1 };
  for (const [type, n] of Object.entries(expectUp)) {
    if ((window.up.byType[type] ?? 0) !== n) {
      failures.push(`${type} up: ${window.up.byType[type] ?? 0}, expected ${n}`);
    }
  }
  for (const type of Object.keys(window.up.byType)) {
    if (!(type in expectUp)) failures.push(`unexpected ${type} up`);
  }
  if ((window.down.byType.PONG ?? 0) !== 1) {
    failures.push(`PONG down: ${window.down.byType.PONG ?? 0}, expected 1`);
  }
  for (const type of Object.keys(window.down.byType)) {
    if (type !== 'PONG') failures.push(`unexpected ${type} down`);
  }
  const steady = meter.tally(t0 + STEADY_FROM_MS, t0 + STEADY_TO_MS);
  const ms = STEADY_TO_MS - STEADY_FROM_MS;
  failures.push(...bandFailures('idle up B/s', perSecond(steady.up.bytes, ms), BANDS.idleUp));
  failures.push(...bandFailures('idle down B/s', perSecond(steady.down.bytes, ms), BANDS.idleDown));
  return failures;
}

// Moving upstream over one window: the byte rate against its band, and the MOVE records (10 Hz).
export function movingUpFailures(window: Tally): string[] {
  const ms = window.toMs - window.fromMs;
  const failures = bandFailures('moving up B/s', perSecond(window.up.bytes, ms), BANDS.movingUp);
  const moves = window.up.byType.MOVE ?? 0;
  const expected = (RECORDS_PER_MOVER.expected * ms) / RECORD_WINDOW_MS;
  const slack = (RECORDS_PER_MOVER.tolerance * ms) / RECORD_WINDOW_MS;
  if (Math.abs(moves - expected) > slack) failures.push(`${moves} MOVE sent, expected ${expected}`);
  return failures;
}

// Downstream with `movers` visible movers over one window (a multiple of 10 s): the byte rate
// against its band, the UPDATE records of each mover (100 +- 5 per 10 s, exactly `movers` of
// them) and the tick stamp advancing 100 +- 2 per 10 s since the last one before the window.
export function moverFailures(meter: Meter, window: Tally, movers: number, band: Band): string[] {
  const ms = window.toMs - window.fromMs;
  const scale = ms / RECORD_WINDOW_MS;
  const failures = bandFailures('downstream B/s', perSecond(window.down.bytes, ms), band);
  if (window.moverRecords.size !== movers) {
    failures.push(`${window.moverRecords.size} movers heard from, expected ${movers}`);
  }
  for (const [slot, n] of window.moverRecords) {
    if (Math.abs(n - RECORDS_PER_MOVER.expected * scale) > RECORDS_PER_MOVER.tolerance * scale) {
      failures.push(`slot ${slot}: ${n} records, expected ${RECORDS_PER_MOVER.expected * scale}`);
    }
  }
  const before = meter.lastTickBefore(window.fromMs);
  const last = window.ticks[window.ticks.length - 1];
  if (before === undefined || last === undefined) {
    failures.push('no tick stamp to measure the tick rate with');
  } else {
    const advance = (last - before) / scale;
    if (Math.abs(advance - TICK_ADVANCE.expected) > TICK_ADVANCE.tolerance) {
      failures.push(`the tick advanced ${advance} per 10 s, expected 100 +- 2`);
    }
  }
  return failures;
}

// Sleepers in view cost nothing: no byte beyond the keep-alive answer, while the bot does see
// sleepers (a bot that sees none proves nothing).
export function sleeperFailures(window: Tally, sleepersSeen: number): string[] {
  const failures: string[] = [];
  const beyondKeepAlive = window.down.bytes - window.down.keepAliveBytes;
  if (beyondKeepAlive !== 0) failures.push(`${beyondKeepAlive} B beyond the keep-alive`);
  if (sleepersSeen === 0) failures.push('the bot sees no sleeper');
  return failures;
}

// The p99 of tick durations in ms: the value at rank ceil(0.99 n).
export function p99(samples: readonly number[]): number {
  if (samples.length === 0) throw new RangeError('no samples');
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(0.99 * sorted.length) - 1];
}

export function tickTimeFailures(samples: readonly number[], expected = 600): string[] {
  const failures: string[] = [];
  if (samples.length !== expected)
    failures.push(`${samples.length} ticks measured, not ${expected}`);
  const value = samples.length > 0 ? p99(samples) : Number.NaN;
  if (!(value <= TICK_P99_MS)) failures.push(`tick p99 ${value} ms is over ${TICK_P99_MS} ms`);
  return failures;
}

export interface Attempt {
  samples: readonly number[];
  starved: readonly string[];
  text: string;
}

export interface Verdict {
  ok: boolean;
  attempts: number;
  message: string;
}

export async function judgeAttempts(
  run: (attempt: number) => Promise<Attempt>,
  expected = 600,
): Promise<Verdict> {
  const texts: string[] = [];
  let failures: string[] = [];
  let attempts: number;
  for (attempts = 1; attempts <= 2; attempts++) {
    const attempt = await run(attempts);
    texts.push(`run ${attempts}: ${attempt.text}`);
    const timing = tickTimeFailures(attempt.samples, expected);
    const wrongCount = attempt.samples.length !== expected;
    failures = [...timing, ...attempt.starved];
    // Only a pure timing miss is worth a second measurement; a starved or short run measured
    // nothing, and a second run would hide that.
    const timingOnly = !wrongCount && attempt.starved.length === 0;
    if (failures.length === 0 || !timingOnly) break;
  }
  const used = Math.min(attempts, 2);
  const message = [...texts, ...failures.map((f) => `run ${used}: ${f}`)].join(' | ');
  return { ok: failures.length === 0, attempts: used, message };
}
