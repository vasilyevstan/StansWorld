import { describe, expect, it } from 'vitest';
import { Motion } from '@stansworld/protocol';
import {
  blendPose,
  lerpHeading,
  pushSnapshot,
  renderTimeMs,
  sampleAt,
  stampToServerMs,
  type Snapshot,
} from './interpolation';

const snap = (t: number, x: number, state: number = Motion.run, z = 0, heading = 0): Snapshot => ({
  t,
  x,
  z,
  heading,
  state,
});

describe('stampToServerMs', () => {
  it('unwraps the u8 tick against the synchronised current tick', () => {
    expect(stampToServerMs(12_345, 123)).toBe(12_300);
    expect(stampToServerMs(12_345, 122)).toBe(12_200);
    expect(stampToServerMs(12_345, 125)).toBe(12_500);
    // tick 300 is stamp 44; stamps just behind and ahead
    expect(stampToServerMs(30_050, 44)).toBe(30_000);
    expect(stampToServerMs(30_050, 43)).toBe(29_900);
    expect(stampToServerMs(30_050, 46)).toBe(30_200);
    // near the wrap at tick 256
    expect(stampToServerMs(25_600, 255)).toBe(25_500);
    expect(stampToServerMs(25_500, 0)).toBe(25_600);
  });

  it('stays correct after an idle gap longer than the 25.6 s a stamp spans', () => {
    const now = 100_000_000;
    const stamp = Math.floor((now - 400) / 100) % 256;
    expect(stampToServerMs(now, stamp)).toBe(now - 400);
  });
});

describe('renderTimeMs', () => {
  it('draws 120 ms in the past', () => {
    expect(renderTimeMs(10_000)).toBe(9_880);
  });
});

describe('lerpHeading', () => {
  it('takes the shortest arc across the wrap, in both directions', () => {
    expect(lerpHeading(250, 10, 0.5)).toBe(2);
    expect(lerpHeading(10, 250, 0.25)).toBe(6);
    expect(lerpHeading(250, 10, 0.25)).toBe(254);
    expect(lerpHeading(0, 64, 0.5)).toBe(32);
    expect(lerpHeading(64, 0, 0.5)).toBe(32);
  });

  it('returns the ends at 0 and 1 and resolves a half turn one way', () => {
    expect(lerpHeading(30, 200, 0)).toBe(30);
    expect(lerpHeading(30, 200, 1)).toBeCloseTo(200, 9);
    expect(lerpHeading(0, 128, 0.5)).toBe(192);
    expect(lerpHeading(255, 1, 1)).toBeCloseTo(1, 9);
  });
});

describe('pushSnapshot', () => {
  it('keeps the buffer ordered, drops an older stamp and replaces an equal one', () => {
    const buffer: Snapshot[] = [];
    pushSnapshot(buffer, snap(100, 1));
    pushSnapshot(buffer, snap(200, 2));
    pushSnapshot(buffer, snap(150, 9));
    expect(buffer.map((s) => s.t)).toEqual([100, 200]);
    pushSnapshot(buffer, snap(200, 3));
    expect(buffer.map((s) => s.x)).toEqual([1, 3]);
  });

  it('keeps only the newest snapshots', () => {
    const buffer: Snapshot[] = [];
    for (let i = 0; i < 40; i++) pushSnapshot(buffer, snap(i * 100, i));
    expect(buffer).toHaveLength(16);
    expect(buffer[0].t).toBe(2400);
    expect(buffer[15].t).toBe(3900);
    const small: Snapshot[] = [];
    for (let i = 0; i < 5; i++) pushSnapshot(small, snap(i, i), 3);
    expect(small.map((s) => s.t)).toEqual([2, 3, 4]);
  });
});

describe('sampleAt', () => {
  it('has nothing to draw without snapshots', () => {
    expect(sampleAt([], 100)).toBeUndefined();
  });

  it('holds the first position before the first snapshot', () => {
    const s = sampleAt([snap(1000, 4), snap(1100, 5)], 900);
    expect(s).toMatchObject({ x: 4, mode: 'before' });
  });

  it('interpolates linearly between two snapshots, state and heading included', () => {
    const buffer = [snap(1000, 0, Motion.walk, 0, 250), snap(1100, 1, Motion.run, 2, 10)];
    const s = sampleAt(buffer, 1050);
    expect(s).toMatchObject({ x: 0.5, z: 1, heading: 2, state: Motion.walk, mode: 'interpolated' });
    expect(sampleAt(buffer, 1000)).toMatchObject({ mode: 'before', x: 0 });
    expect(sampleAt(buffer, 1025)?.x).toBeCloseTo(0.25, 12);
  });

  it('picks the right pair in a longer buffer', () => {
    const buffer = [snap(0, 0), snap(100, 1), snap(200, 3), snap(300, 6)];
    expect(sampleAt(buffer, 150)?.x).toBeCloseTo(2, 12);
    expect(sampleAt(buffer, 250)?.x).toBeCloseTo(4.5, 12);
    expect(sampleAt(buffer, 100)?.x).toBeCloseTo(1, 12);
  });

  it('extrapolates along the last velocity for at most 300 ms, then holds', () => {
    const buffer = [snap(1000, 0), snap(1100, 0.5)];
    expect(sampleAt(buffer, 1100)).toMatchObject({ x: 0.5, mode: 'extrapolated' });
    expect(sampleAt(buffer, 1300)).toMatchObject({ mode: 'extrapolated' });
    expect(sampleAt(buffer, 1300)?.x).toBeCloseTo(1.5, 12);
    expect(sampleAt(buffer, 1400)?.x).toBeCloseTo(2, 12);
    expect(sampleAt(buffer, 1400)?.mode).toBe('extrapolated');
    expect(sampleAt(buffer, 1401)).toMatchObject({ mode: 'held' });
    expect(sampleAt(buffer, 1401)?.x).toBeCloseTo(2, 12);
    expect(sampleAt(buffer, 5000)?.x).toBeCloseTo(2, 12);
  });

  it('never extrapolates faster than 6 m/s', () => {
    const buffer = [snap(1000, 0), snap(1100, 1)];
    expect(sampleAt(buffer, 1200)?.x).toBeCloseTo(1.6, 12);
    const diagonal = [snap(0, 0, Motion.run, 0), snap(100, 0.6, Motion.run, 0.8)];
    const s = sampleAt(diagonal, 200);
    expect(Math.hypot((s?.x ?? 0) - 0.6, (s?.z ?? 0) - 0.8)).toBeCloseTo(0.6, 12);
  });

  it('holds a standing or lying player and a lone snapshot', () => {
    expect(sampleAt([snap(0, 0), snap(100, 1, Motion.idle)], 300)).toMatchObject({
      x: 1,
      mode: 'held',
    });
    expect(sampleAt([snap(0, 0), snap(100, 1, Motion.lie)], 300)).toMatchObject({ mode: 'held' });
    expect(sampleAt([snap(100, 7)], 400)).toMatchObject({ x: 7, mode: 'held' });
    expect(sampleAt([snap(100, 7), snap(100, 8)], 300)).toMatchObject({ mode: 'held' });
  });

  it('does not glide a player across a long gap that started standing still', () => {
    const buffer = [snap(0, 0, Motion.idle), snap(1000, 1, Motion.walk)];
    expect(sampleAt(buffer, 500)?.x).toBe(0);
    expect(sampleAt(buffer, 900)?.x).toBe(0);
    expect(sampleAt(buffer, 950)?.x).toBeCloseTo(0.5, 12);
    expect(sampleAt(buffer, 999)?.x).toBeCloseTo(0.99, 12);
    const tight = [snap(0, 0, Motion.idle), snap(100, 1, Motion.walk)];
    expect(sampleAt(tight, 50)?.x).toBeCloseTo(0.5, 12);
  });

  it('draws a steady 5 m/s runner at 5 m/s from 100 ms snapshots', () => {
    const buffer: Snapshot[] = [];
    for (let i = 0; i < 30; i++) pushSnapshot(buffer, snap(i * 100, i * 0.5));
    const a = sampleAt(buffer, 1600);
    const b = sampleAt(buffer, 2600);
    expect((b?.x ?? 0) - (a?.x ?? 0)).toBeCloseTo(5, 9);
  });
});

describe('blendPose', () => {
  const at = (x: number, z = 0) => ({ x, z, heading: 0, state: 0 });

  it('snaps when there is nothing drawn yet', () => {
    expect(blendPose(undefined, at(5), 16)).toMatchObject({ snapped: true, pose: { x: 5 } });
  });

  it('snaps beyond 2 m and not at 2 m', () => {
    expect(blendPose(at(0), at(2), 16).snapped).toBe(false);
    expect(blendPose(at(0), at(2.01), 16)).toMatchObject({ snapped: true, pose: { x: 2.01 } });
    expect(blendPose(at(0, 0), at(1.5, 1.5), 16).snapped).toBe(true);
  });

  it('approaches exponentially with a 60 ms time constant', () => {
    expect(blendPose(at(0), at(1), 60).pose.x).toBeCloseTo(1 - Math.exp(-1), 12);
    expect(blendPose(at(0), at(1), 0).pose.x).toBe(0);
    expect(blendPose(at(0), at(1), -5).pose.x).toBe(0);
    expect(blendPose(at(0), at(1), 10_000).pose.x).toBeCloseTo(1, 9);
  });

  it('gives the same result for one 16 ms step as for two 8 ms steps', () => {
    const one = blendPose(at(0), at(1), 16).pose.x;
    const half = blendPose(at(0), at(1), 8).pose;
    const two = blendPose(half, at(1), 8).pose.x;
    expect(two).toBeCloseTo(one, 12);
  });

  it('blends the heading on the short arc and takes the target state', () => {
    const r = blendPose(
      { x: 0, z: 0, heading: 250, state: 1 },
      { x: 0, z: 0, heading: 10, state: 2 },
      60,
    );
    expect(r.pose.state).toBe(2);
    expect(r.pose.heading).toBeCloseTo((250 + 16 * (1 - Math.exp(-1))) % 256, 9);
  });
});
