import type { Clock } from './clock';

export const HOUR_MS = 3_600_000;
export const INACTIVE_TTL_MS = 7 * 24 * HOUR_MS;
export const PURGE_INTERVAL_MS = HOUR_MS;

// The one expiry rule, used by the purge, the roster and the wake path (plan 5.5).
export function isExpired(now: number, lastActiveAt: number, ttlMs: number): boolean {
  return now - lastActiveAt >= ttlMs;
}

// The store side of the purge: removes asleep rows whose last_active_at the predicate calls expired.
export interface PurgeTarget {
  removeAsleepWhere(expired: (lastActiveAt: number) => boolean): number[];
}

export function purgeExpired(
  target: PurgeTarget,
  now: number,
  ttlMs: number,
  log: (message: string) => void = console.log,
): number[] {
  const removed = target.removeAsleepWhere((lastActiveAt) => isExpired(now, lastActiveAt, ttlMs));
  log(`purge: removed ${removed.length} expired character(s)`);
  return removed;
}

export interface Scheduler {
  every(ms: number, task: () => void): { stop(): void };
}

export const systemScheduler: Scheduler = {
  every(ms, task) {
    const timer = setInterval(task, ms);
    timer.unref();
    return { stop: () => clearInterval(timer) };
  },
};

export interface PurgeJobOptions {
  target: PurgeTarget;
  clock: Clock;
  ttlMs: number;
  scheduler?: Scheduler;
  log?: (message: string) => void;
  // Called with the removed ids, so the in-memory sleeper index can FORGET them.
  onRemoved?: (ids: number[]) => void;
}

// Runs once now (boot) and then hourly.
export function startPurgeJob(options: PurgeJobOptions): { runOnce(): number[]; stop(): void } {
  const { target, clock, ttlMs, scheduler = systemScheduler, log, onRemoved } = options;
  const runOnce = () => {
    const removed = purgeExpired(target, clock.now(), ttlMs, log);
    if (removed.length > 0) onRemoved?.(removed);
    return removed;
  };
  runOnce();
  const handle = scheduler.every(PURGE_INTERVAL_MS, () => {
    try {
      runOnce();
    } catch (error) {
      (log ?? console.error)(`purge failed: ${String(error)}`);
    }
  });
  return { runOnce, stop: () => handle.stop() };
}
