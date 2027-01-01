import { describe, expect, it } from 'vitest';
import { HARD_BUFFER_BYTES, NET_TICK_MS, SILENCE_MS, SOFT_BUFFER_BYTES, pressure } from './limits';

describe('the transport limits', () => {
  it('are the plan’s figures', () => {
    expect(NET_TICK_MS).toBe(100);
    expect(SILENCE_MS).toBe(45_000);
    expect(SOFT_BUFFER_BYTES).toBe(16 * 1024);
    expect(HARD_BUFFER_BYTES).toBe(256 * 1024);
  });

  it('the socket buffer is congested above 16 KiB, not at it', () => {
    expect(pressure(0, 0)).toBe('ok');
    expect(pressure(SOFT_BUFFER_BYTES, 0)).toBe('ok');
    expect(pressure(SOFT_BUFFER_BYTES + 1, 0)).toBe('congested');
  });

  it('retained bytes alone never congest the socket', () => {
    expect(pressure(0, 100_000)).toBe('ok');
    expect(pressure(SOFT_BUFFER_BYTES, 100_000)).toBe('ok');
  });

  it('more than 256 KiB pending (buffer plus retained) terminates, exactly 256 KiB does not', () => {
    expect(pressure(HARD_BUFFER_BYTES, 0)).toBe('congested');
    expect(pressure(HARD_BUFFER_BYTES + 1, 0)).toBe('terminate');
    expect(pressure(100_000, HARD_BUFFER_BYTES - 100_000)).toBe('congested');
    expect(pressure(100_000, HARD_BUFFER_BYTES - 100_000 + 1)).toBe('terminate');
    expect(pressure(SOFT_BUFFER_BYTES + 1, HARD_BUFFER_BYTES)).toBe('terminate');
  });

  it('retained bytes count towards the cut even when the buffer is below 16 KiB', () => {
    expect(pressure(0, HARD_BUFFER_BYTES)).toBe('ok');
    expect(pressure(SOFT_BUFFER_BYTES, HARD_BUFFER_BYTES)).toBe('terminate');
  });
});
