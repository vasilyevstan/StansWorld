import { describe, expect, it } from 'vitest';
import { serverTick, unwrapTick, wireBytes } from './index';

describe('unwrapTick', () => {
  it('resolves against the current server tick: late join at tick 300, stamp 0x2c', () => {
    expect(unwrapTick(serverTick(30_050), 0x2c)).toBe(300);
    expect(serverTick(30_099)).toBe(300);
  });

  it('survives an idle gap longer than 12.8 s because the reference is the server clock', () => {
    const previousStamp = 1000;
    const now = previousStamp + 200;
    expect(unwrapTick(previousStamp, now % 256)).not.toBe(now);
    expect(unwrapTick(now, now % 256)).toBe(now);
    expect(unwrapTick(now, (now - 3) % 256)).toBe(now - 3);
  });

  it('resolves an exact half turn forward', () => {
    expect(unwrapTick(200, 0x48)).toBe(328);
    expect(unwrapTick(0, 128)).toBe(128);
    expect(unwrapTick(1000, (1000 + 128) % 256)).toBe(1128);
  });

  it('counts across the 255 to 0 wrap', () => {
    for (let i = 0; i < 20; i++) expect(unwrapTick(250 + i, (250 + i) % 256)).toBe(250 + i);
    expect(unwrapTick(255, 0)).toBe(256);
    expect(unwrapTick(256, 255)).toBe(255);
    expect(unwrapTick(1_000_000, 1_000_000 % 256)).toBe(1_000_000);
  });

  it('jumps at most half a turn either way and rejects non-bytes', () => {
    expect(unwrapTick(1000, (1000 + 127) % 256)).toBe(1127);
    expect(unwrapTick(1000, (1000 - 127 + 256) % 256)).toBe(873);
    expect(() => unwrapTick(0, 256)).toThrow(RangeError);
    expect(() => unwrapTick(0, -1)).toThrow(RangeError);
  });
});

describe('wireBytes', () => {
  it('adds a 2-byte server header, or 4 from 126 bytes', () => {
    expect(wireBytes('server', 0)).toBe(2);
    expect(wireBytes('server', 125)).toBe(127);
    expect(wireBytes('server', 126)).toBe(130);
    expect(wireBytes('server', 65_535)).toBe(65_539);
  });

  it('adds a 6-byte masked client header, plus the extended length from 126 bytes', () => {
    expect(wireBytes('client', 1)).toBe(7);
    expect(wireBytes('client', 13)).toBe(19);
    expect(wireBytes('client', 125)).toBe(131);
    expect(wireBytes('client', 126)).toBe(134);
  });

  it('rejects impossible payload lengths', () => {
    expect(() => wireBytes('server', -1)).toThrow(RangeError);
    expect(() => wireBytes('server', 65_536)).toThrow(RangeError);
    expect(() => wireBytes('client', 1.5)).toThrow(RangeError);
  });

  it('reproduces the plan budgets: one 7-byte MOVE upstream is 13 B, a 20-mover tick 1.47 KB/s', () => {
    expect(wireBytes('client', 7)).toBe(13);
    // 20 movers: UPDATE 3 + 7 * 20 = 143 B payload, 10 frames a second.
    expect(wireBytes('server', 143) * 10).toBe(1470);
  });
});
