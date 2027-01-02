import { describe, expect, it } from 'vitest';
import { quantise } from '@stansworld/protocol';
import { MoveSender } from './mover';

const pose = (x: number, z = 10, heading = 0, state = 0) => ({ x, z, heading, state });

describe('MoveSender', () => {
  const spawn = { x: quantise(10), z: quantise(10), heading: 0 };

  it('sends nothing while the pose equals the last one sent (or the spawn)', () => {
    const sender = new MoveSender();
    sender.reset(spawn);
    expect(sender.next(pose(10), 0)).toBeUndefined();
    expect(sender.next(pose(10), 5000)).toBeUndefined();
  });

  it('quantises and sends only x, z, heading and state', () => {
    const sender = new MoveSender();
    sender.reset(spawn);
    const move = sender.next(pose(10.5, 11.25, 64, 2), 0);
    expect(move).toEqual({
      type: 'MOVE',
      x: quantise(10.5),
      z: quantise(11.25),
      heading: 64,
      state: 2,
    });
    expect(Object.keys(move ?? {}).sort()).toEqual(['heading', 'state', 'type', 'x', 'z']);
  });

  it('sends on a change of heading alone, of state alone, and ignores a change below a step', () => {
    const sender = new MoveSender();
    sender.reset(spawn);
    expect(sender.next(pose(10, 10, 5), 0)).toMatchObject({ heading: 5 });
    expect(sender.next(pose(10, 10, 5, 1), 100)).toMatchObject({ state: 1 });
    expect(sender.next(pose(10.001, 10, 5, 1), 200)).toBeUndefined();
  });

  it('sends at most 10 per second: a change inside 100 ms waits and goes out after it', () => {
    const sender = new MoveSender();
    sender.reset(spawn);
    expect(sender.next(pose(11), 1000)).toBeDefined();
    expect(sender.next(pose(11.2), 1050)).toBeUndefined();
    expect(sender.next(pose(11.3), 1099)).toBeUndefined();
    expect(sender.next(pose(11.4), 1100)).toMatchObject({ x: quantise(11.4) });
    expect(sender.next(pose(11.4), 1300)).toBeUndefined();
  });

  it('counts 10 MOVEs in one second of per-frame changes', () => {
    const sender = new MoveSender();
    sender.reset(spawn);
    let sent = 0;
    for (let t = 0; t < 1000; t += 16) if (sender.next(pose(10 + t / 100), t)) sent++;
    expect(sent).toBeLessThanOrEqual(10);
    expect(sent).toBeGreaterThanOrEqual(9);
  });

  it('refuses a motion value outside 0 to 6, so state bits 3 to 7 stay zero', () => {
    const sender = new MoveSender();
    sender.reset(spawn);
    for (const bad of [7, 8, 16, 255, -1, 1.5]) {
      expect(() => sender.next(pose(11, 10, 0, bad), 0)).toThrow(RangeError);
    }
    for (let state = 0; state <= 6; state++) {
      const move = new MoveSender();
      move.reset(spawn);
      expect(move.next(pose(12, 10, 0, state), 0)?.state).toBe(state);
    }
  });

  it('wraps the heading into a byte and clamps position to the world', () => {
    const sender = new MoveSender();
    sender.reset(spawn);
    expect(sender.next(pose(-5, 2000, 256), 0)).toMatchObject({ x: 0, z: 0xffff, heading: 0 });
  });

  it('sends the corrected position at once, even standing still and inside the interval', () => {
    const sender = new MoveSender();
    sender.reset(spawn);
    expect(sender.next(pose(12), 1000)).toBeDefined();
    expect(sender.next(pose(12.5), 1050)).toBeUndefined();
    const corrected = { x: quantise(11), z: quantise(10), heading: 7 };
    expect(sender.afterCorrect(corrected, 1060)).toEqual({ type: 'MOVE', ...corrected, state: 0 });
    // the pending 12.5 is dropped: the player was reset to 11, so nothing more is owed
    expect(sender.next(pose(11, 10, 7), 1200)).toBeUndefined();
    expect(sender.next(pose(11.5, 10, 7), 1100)).toBeUndefined();
    expect(sender.next(pose(11.5, 10, 7), 1160)).toBeDefined();
  });

  it('reset at a new session owes the server nothing', () => {
    const sender = new MoveSender();
    sender.reset(spawn);
    sender.next(pose(12), 0);
    sender.reset({ x: quantise(50), z: quantise(60), heading: 3 });
    expect(sender.next(pose(50, 60, 3), 10)).toBeUndefined();
    expect(sender.next(pose(50.5, 60, 3), 20)).toBeDefined();
  });
});
