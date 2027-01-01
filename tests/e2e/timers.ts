// Shortened timers for the browser tests (plan 10). The server sleeps an idle player after 8 s and
// gives a lost connection 8 s; the client sends activity every 0.5 s and pings every 1 s, and its
// own grace ends before the server's.
export const TEST_TIMERS = {
  idleSleepMs: 8000,
  graceMs: 8000,
  client: { activityMs: 500, pingMs: 1000, hiddenSleepMs: 3000, graceMs: 6000 },
};
