import { describe, expect, it } from 'vitest';
import { ClockSync, echoRoundTrip, echoStamp } from './clockSync';

const sample = (sentAt: number, receivedAt: number, serverTime: number) => ({
  sentAt,
  receivedAt,
  serverTime,
});

describe('ClockSync', () => {
  it('is not synchronised before a sample, and refuses to guess', () => {
    const sync = new ClockSync();
    expect(sync.synced).toBe(false);
    expect(() => sync.serverNow(10)).toThrow(RangeError);
  });

  it('assumes the server stamped the time half way through the round trip', () => {
    const sync = new ClockSync();
    sync.add(sample(1000, 1100, 5050));
    expect(sync.synced).toBe(true);
    expect(sync.rttMs).toBe(100);
    expect(sync.serverNow(1100)).toBe(5100);
    expect(sync.serverNow(2000)).toBe(6000);
    expect(sync.serverTickAt(2000)).toBe(60);
  });

  it('is not moved by one slow sample, whichever order it arrives in', () => {
    const fast = sample(1000, 1040, 5020);
    const slow = sample(2000, 2400, 6500);
    for (const order of [
      [fast, slow],
      [slow, fast],
      [slow, slow, fast, slow],
    ]) {
      const sync = new ClockSync();
      order.forEach((s) => sync.add(s));
      expect(sync.serverNow(3000)).toBe(7000);
      expect(sync.rttMs).toBe(40);
    }
  });

  it('prefers the newest of two samples with the same round trip', () => {
    const sync = new ClockSync();
    sync.add(sample(0, 100, 4050));
    sync.add(sample(1000, 1100, 5060));
    expect(sync.serverNow(2000)).toBe(6010);
  });

  it('keeps only the latest eight samples', () => {
    const sync = new ClockSync();
    sync.add(sample(0, 10, 4005));
    for (let i = 1; i <= 8; i++) sync.add(sample(i * 1000, i * 1000 + 300, i * 1000 + 4300));
    expect(sync.rttMs).toBe(300);
  });

  it('forgets everything on reset and ignores impossible samples', () => {
    const sync = new ClockSync();
    sync.add(sample(0, 100, 4050));
    sync.reset();
    expect(sync.synced).toBe(false);
    sync.add(sample(100, 50, 4050));
    sync.add(sample(0, 10, Number.NaN));
    expect(sync.synced).toBe(false);
  });
});

describe('echoRoundTrip', () => {
  it('measures a PING echo against the local clock', () => {
    expect(echoRoundTrip(1500, echoStamp(1000))).toBe(500);
    expect(echoRoundTrip(1000.9, 1000)).toBe(0);
  });

  it('works across the u32 wrap of the stamp', () => {
    const t = echoStamp(2 ** 32 - 50);
    expect(echoRoundTrip(2 ** 32 + 70, t)).toBe(120);
  });

  it('rejects an echo from the future, or one that is not a u32', () => {
    expect(echoRoundTrip(1000, 1500)).toBeNull();
    expect(echoRoundTrip(1000, -1)).toBeNull();
    expect(echoRoundTrip(1000, 2 ** 32)).toBeNull();
    expect(echoRoundTrip(1000, 1.5)).toBeNull();
  });
});
