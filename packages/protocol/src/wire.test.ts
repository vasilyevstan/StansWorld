import { describe, expect, it } from 'vitest';
import { unwrapTick, wireBytes } from './index';

describe('unwrapTick', () => {
  it('counts up across the u8 wrap', () => {
    let tick = 250;
    const seen: number[] = [];
    for (let i = 0; i < 20; i++) {
      tick = unwrapTick(tick, (250 + i) % 256);
      seen.push(tick);
    }
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => 250 + i));
    expect(unwrapTick(255, 0)).toBe(256);
    expect(unwrapTick(511, 0)).toBe(512);
    expect(unwrapTick(1_000_000, 1_000_000 % 256)).toBe(1_000_000);
  });

  it('resolves a slightly older stamp backwards, also across the wrap', () => {
    expect(unwrapTick(257, 255)).toBe(255);
    expect(unwrapTick(260, 259 % 256)).toBe(259);
    expect(unwrapTick(300, 290 % 256)).toBe(290);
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
