// "Removed in …" for an asleep character, from its expiry and the server's clock (plan 7.5).
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export function removalText(expiresAt: number | null, serverNowMs: number): string | undefined {
  if (expiresAt === null) return undefined;
  const left = expiresAt - serverNowMs;
  if (left < HOUR_MS) return 'removed in < 1 h';
  if (left < DAY_MS) return `removed in ${Math.floor(left / HOUR_MS)} h`;
  return `removed in ${Math.floor(left / DAY_MS)} d`;
}

// The server's clock now: the time it sent with the list plus what has passed here since.
export function serverNow(serverTimeMs: number, fetchedAtMs: number, nowMs: number): number {
  return serverTimeMs + Math.max(0, nowMs - fetchedAtMs);
}
