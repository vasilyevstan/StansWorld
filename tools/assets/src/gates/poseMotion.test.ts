import { describe, expect, it } from 'vitest';
import {
  POSE_LIMITS as L,
  judgeBreath,
  judgeFloor,
  judgeLying,
  judgePlan,
  judgeSeams,
} from './poseMotion';

const floor = (visible: number, opaque = visible) => [{ clip: 'sleep', frame: 0, visible, opaque }];
const breath = (
  p95: number,
  breaths: number,
  seconds: number,
  vertices: number = L.torsoVertices,
) => ({
  p95,
  breaths,
  seconds,
  vertices,
});

describe('the limits of the pose gates sit where the ruling put them (GA4 to GA6)', () => {
  it('gate 4: the lowest vertex rests within [-2, +3] mm, visible and opaque each', () => {
    expect(judgeFloor(floor(-2))).toEqual([]);
    expect(judgeFloor(floor(3))).toEqual([]);
    expect(judgeFloor(floor(-2.01))).toHaveLength(2);
    expect(judgeFloor(floor(3.01))).toHaveLength(2);
    expect(judgeFloor(floor(0, 3.5))).toEqual([
      'gate 4: sleep frame 0: the lowest opaque vertex is at 3.50 mm, outside [-2, 3] mm',
    ]);
    expect(judgeFloor(floor(-2.79, 0))[0]).toContain('lowest visible');
    expect(judgeFloor(floor(Number.NaN))).toHaveLength(2);
  });

  it('gate 4: the pelvis stays within 20 mm of its origin', () => {
    expect(judgePlan([{ clip: 'idle', frame: 4, offset: 20 }])).toEqual([]);
    expect(judgePlan([{ clip: 'idle', frame: 4, offset: 20.01 }])).toHaveLength(1);
    expect(judgePlan([{ clip: 'idle', frame: 4, offset: Number.NaN }])).toHaveLength(1);
  });

  it('gate 9: spine 20 deg, arm fraction 0.80, head 20 deg', () => {
    const ok = { frame: 0, spineDegrees: 20, armFraction: 0.8, headDegrees: 20 };
    expect(judgeLying([ok])).toEqual([]);
    expect(judgeLying([{ ...ok, spineDegrees: 20.1 }])[0]).toContain('spine');
    expect(judgeLying([{ ...ok, armFraction: 0.79 }])[0]).toContain('arm fraction');
    expect(judgeLying([{ ...ok, headDegrees: 20.1 }])[0]).toContain('head');
    expect(judgeLying([{ ...ok, headDegrees: Number.NaN }])).toHaveLength(1);
  });

  it('gate 2: seams 1.0 mm, joins 45 mm (idle to lie_down) and 20 mm (sleep to get_up)', () => {
    const joins = (a: number, b: number) => [
      { name: 'idle to lie_down frame 0', mm: a },
      { name: 'sleep to get_up frame 0', mm: b },
    ];
    expect(judgeSeams([{ name: 'loop', mm: 1 }], joins(45, 20))).toEqual([]);
    expect(judgeSeams([{ name: 'loop', mm: 1.01 }], joins(45, 20))).toHaveLength(1);
    expect(judgeSeams([], joins(45.01, 20))[0]).toContain('idle to lie_down');
    expect(judgeSeams([], joins(45, 20.01))[0]).toContain('sleep to get_up');
    expect(judgeSeams([{ name: 'loop', mm: Number.NaN }], joins(1, 1))).toHaveLength(1);
  });

  it('gate 3: idle in [6.3, 24], sleep at least 2.7 and at most 0.66 of idle, period ratio 1.8', () => {
    const sleep = breath(3, 1, 5);
    expect(judgeBreath(breath(6.3, 2, 4), sleep)).toEqual([]);
    expect(judgeBreath(breath(24, 2, 4), breath(15.84, 1, 5))).toEqual([]);
    expect(judgeBreath(breath(6.29, 2, 4), sleep)[0]).toContain('idle torso p95');
    expect(judgeBreath(breath(24.01, 2, 4), breath(3, 1, 5))[0]).toContain('idle torso p95');
    expect(judgeBreath(breath(10, 2, 4), breath(2.69, 1, 5))[0]).toContain('sleep torso p95');
    expect(judgeBreath(breath(10, 2, 4), breath(2.7, 1, 5))).toEqual([]);
    expect(judgeBreath(breath(10, 2, 4), breath(6.61, 1, 5))[0]).toContain('of idle');
    expect(judgeBreath(breath(10, 2, 4), breath(6.6, 1, 5))).toEqual([]);
    expect(judgeBreath(breath(10, 2, 4), breath(3, 0, 5)).join('\n')).toContain('no breath');
    expect(judgeBreath(breath(10, 0, 4), breath(3, 1, 5)).join('\n')).toContain('no breath');
    // periods 2.0 s (idle) and 5.0 s (sleep): ratio 2.5. Two breaths in the sleep loop make 1.25.
    expect(judgeBreath(breath(10, 2, 4), breath(3, 2, 5))[0]).toContain('period');
    expect(judgeBreath(breath(10, 2, 4), breath(3, 1, 3.6))).toEqual([]);
    expect(judgeBreath(breath(10, 2, 4), breath(3, 1, 3.5))).toHaveLength(1);
    expect(judgeBreath(breath(10, 0, 4), sleep)[0]).toContain('no breath');
  });

  it('gate 3: the torso is the 1,118 vertices of the real pack', () => {
    expect(judgeBreath(breath(10, 2, 4, 1117), breath(3, 1, 5))[0]).toContain(
      '1117 torso vertices',
    );
  });
});
