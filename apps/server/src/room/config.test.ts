import { describe, expect, it } from 'vitest';
import { resolveRoomConfig } from './config';
import { RoomError } from './errors';

describe('resolveRoomConfig', () => {
  it('uses the plan defaults', () => {
    expect(resolveRoomConfig(604_800_000)).toEqual({
      maxAwake: 32,
      idleSleepMs: 120_000,
      graceMs: 15_000,
      helloTimeoutMs: 5_000,
      checkpointMs: 5_000,
      ttlMs: 604_800_000,
    });
  });

  it('accepts maxAwake from 1 to 255 only', () => {
    expect(resolveRoomConfig(1000, { maxAwake: 1 }).maxAwake).toBe(1);
    expect(resolveRoomConfig(1000, { maxAwake: 255 }).maxAwake).toBe(255);
    for (const bad of [0, 256, 1.5, NaN, Infinity, -1]) {
      expect(() => resolveRoomConfig(1000, { maxAwake: bad })).toThrow(RoomError);
    }
  });

  it('refuses a non-positive or non-finite interval', () => {
    for (const key of ['idleSleepMs', 'graceMs', 'helloTimeoutMs', 'checkpointMs'] as const) {
      for (const bad of [0, -5, NaN, Infinity]) {
        expect(() => resolveRoomConfig(1000, { [key]: bad }), `${key} ${bad}`).toThrow(/positive/);
      }
    }
    expect(() => resolveRoomConfig(0)).toThrow(/ttlMs/);
  });
});
