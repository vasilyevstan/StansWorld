import { describe, expect, it } from 'vitest';
import { readDecodedPack } from '../decodedPack';
import { poseGateDocument } from '../poseGateTesting';
import { EYE_LIMITS, judgeEyeCurves, measureEyeCurves, type EyeCurves } from './poseEyeGate';

const flat = (n: number, v: number): number[] => Array.from({ length: n }, () => v);

/** The shipped curves, rounded: idle blinks over 7 frames down to 6 %, lie_down closes, sleep holds 6 %, get_up opens. */
function shipped(): EyeCurves {
  const idle = flat(121, 1);
  [0.83, 0.5, 0.2, 0.06, 0.2, 0.5, 0.83].forEach((v, i) => (idle[65 + i] = v));
  const lie = Array.from({ length: 46 }, (_, f) => Math.max(0.06, 1 - Math.max(0, f - 6) / 39));
  return {
    idle,
    lie_down: lie,
    sleep: flat(151, 0.06),
    get_up: [...lie].reverse(),
    referencePixels: [38025, 40000, 52000, 45000],
    skipped: 0,
  };
}

describe('gate 6 judge (L62)', () => {
  it('pins the limits', () => {
    expect(EYE_LIMITS).toEqual({
      closed: 0.089,
      blinkBelow: 0.99,
      blinkMin: 3,
      blinkMax: 15,
      blinkDeepest: 0.3,
      monotone: 0.02,
      pixelFloor: 5000,
    });
  });

  it('passes the shipped curves', () => {
    expect(judgeEyeCurves(shipped())).toEqual([]);
  });

  describe('C1 closed', () => {
    it.each([
      ['a sleep frame in the middle', (c: EyeCurves) => (c.sleep[77] = 0.0891)],
      ['the first sleep frame', (c: EyeCurves) => (c.sleep[0] = 0.0891)],
      ['the last sleep frame', (c: EyeCurves) => (c.sleep[150] = 0.0891)],
      ['the last lie_down frame', (c: EyeCurves) => (c.lie_down[45] = 0.0891)],
      ['the first get_up frame', (c: EyeCurves) => (c.get_up[0] = 0.0891)],
    ])('fails %s above 8.9 %%', (_, edit) => {
      const c = shipped();
      edit(c);
      expect(judgeEyeCurves(c).join('\n')).toContain('closed');
    });

    it('passes exactly 8.9 % and does not judge the open frames of lie_down and get_up', () => {
      const c = shipped();
      c.sleep[10] = 0.089;
      c.lie_down = c.lie_down.map((v) => Math.max(v, 0.089));
      c.get_up = [...c.lie_down].reverse();
      expect(judgeEyeCurves(c)).toEqual([]);
    });

    it('fails a NaN reading', () => {
      const c = shipped();
      c.sleep[3] = Number.NaN;
      expect(judgeEyeCurves(c).join('\n')).toContain('closed');
    });

    it('fails eyes that stay open in sleep: the shell shrunk 1 mm reads 12.9 %, the pivot 3 mm up 14.5 %', () => {
      for (const v of [0.1288, 0.1452, 0.5632, 1]) {
        const c = shipped();
        c.sleep = flat(151, v);
        expect(judgeEyeCurves(c).join('\n')).toContain('closed');
      }
    });
  });

  describe('C2 blink', () => {
    it('fails no blink at all', () => {
      const c = shipped();
      c.idle = flat(121, 1);
      expect(judgeEyeCurves(c).join('\n')).toContain('blink');
    });

    it('fails a 2-frame flicker and passes 3 frames', () => {
      const c = shipped();
      c.idle = flat(121, 1);
      c.idle[65] = 0.1;
      c.idle[66] = 0.1;
      expect(judgeEyeCurves(c).join('\n')).toContain('2 frames');
      c.idle[67] = 0.1;
      expect(judgeEyeCurves(c)).toEqual([]);
    });

    it('fails a 20-frame slow close and passes 15 frames, fails 16', () => {
      const c = shipped();
      c.idle = flat(121, 1);
      for (let i = 0; i < 15; i++) c.idle[40 + i] = 0.1;
      expect(judgeEyeCurves(c)).toEqual([]);
      c.idle[55] = 0.1;
      expect(judgeEyeCurves(c).join('\n')).toContain('16 frames');
      for (let i = 0; i < 20; i++) c.idle[40 + i] = 0.1;
      expect(judgeEyeCurves(c).join('\n')).toContain('20 frames');
    });

    it('fails a held closed idle: one run of the whole clip', () => {
      const c = shipped();
      c.idle = flat(121, 0.06);
      expect(judgeEyeCurves(c).join('\n')).toContain('121 frames');
    });

    it('fails a half blink, lids at 50 %: the deepest frame reads 83.5 %', () => {
      const c = shipped();
      c.idle = flat(121, 1);
      for (let i = 0; i < 7; i++) c.idle[65 + i] = 0.835;
      expect(judgeEyeCurves(c).join('\n')).toContain('deepest');
    });

    it('passes a deepest frame at exactly 30 % and fails 30.1 %', () => {
      const c = shipped();
      c.idle = flat(121, 1);
      for (let i = 0; i < 7; i++) c.idle[65 + i] = 0.5;
      c.idle[68] = 0.3;
      expect(judgeEyeCurves(c)).toEqual([]);
      c.idle[68] = 0.301;
      expect(judgeEyeCurves(c).join('\n')).toContain('deepest');
    });

    it('counts 99 % as open: a frame at 0.99 is not a lid movement and 0.9899 is', () => {
      const c = shipped();
      c.idle = flat(121, 0.99);
      expect(judgeEyeCurves(c).join('\n')).toContain('blink');
      const d = shipped();
      d.idle = flat(121, 1);
      for (let i = 0; i < 3; i++) d.idle[60 + i] = 0.2;
      d.idle[63] = 0.9899;
      expect(judgeEyeCurves(d)).toEqual([]);
    });

    it('judges two blinks independently: one good and one flicker fails', () => {
      const c = shipped();
      c.idle[100] = 0.1;
      expect(judgeEyeCurves(c).join('\n')).toContain('1 frames');
    });
  });

  describe('C3 monotone', () => {
    it('fails a re-opening bump of 30 points and of 3 points in lie_down, passes 2 points', () => {
      for (const bump of [0.3, 0.03]) {
        const c = shipped();
        c.lie_down[30] = c.lie_down[29] + bump;
        expect(judgeEyeCurves(c).join('\n')).toContain('lie_down');
      }
      const ok = shipped();
      ok.lie_down[30] = ok.lie_down[29] + 0.02;
      expect(judgeEyeCurves(ok)).toEqual([]);
    });

    it('fails a dip of 30 points and of 3 points in get_up, passes 2 points', () => {
      for (const dip of [0.3, 0.03]) {
        const c = shipped();
        c.get_up[30] = c.get_up[29] - dip;
        expect(judgeEyeCurves(c).join('\n')).toContain('get_up');
      }
      const ok = shipped();
      ok.get_up[30] = ok.get_up[29] - 0.02;
      expect(judgeEyeCurves(ok)).toEqual([]);
    });

    it('measures the rise from the running minimum, not from the previous frame', () => {
      const c = shipped();
      c.lie_down[20] = 0.5;
      c.lie_down[21] = 0.52;
      c.lie_down[22] = 0.54;
      c.lie_down[23] = 0.56;
      expect(judgeEyeCurves(c).join('\n')).toContain('lie_down');
    });
  });

  describe('C4 reference', () => {
    it('fails a view with fewer than 5,000 open pixels and passes exactly 5,000', () => {
      const c = shipped();
      c.referencePixels = [5000, 40000];
      expect(judgeEyeCurves(c)).toEqual([]);
      c.referencePixels = [4999, 40000];
      expect(judgeEyeCurves(c).join('\n')).toContain('4999');
    });

    it('fails any skipped view', () => {
      const c = shipped();
      c.skipped = 1;
      expect(judgeEyeCurves(c).join('\n')).toContain('skipped');
    });
  });

  it('fails a curve of the wrong length or an empty clip rather than passing it', () => {
    const c = shipped();
    c.sleep = [];
    expect(judgeEyeCurves(c).length).toBeGreaterThan(0);
  });

  it('fails a lie_down whose last frame is open and a get_up whose first frame is open', () => {
    const lie = shipped();
    lie.lie_down[45] = 1;
    expect(judgeEyeCurves(lie).join('\n')).toContain('closed, lie_down frame 45');
    const up = shipped();
    up.get_up[0] = 1;
    expect(judgeEyeCurves(up).join('\n')).toContain('closed, get_up frame 0');
  });
});

describe('measureEyeCurves (E22)', () => {
  it('measures every clip to its last frame: idle 121, lie_down 46, sleep 151, get_up 46', () => {
    const c = measureEyeCurves(readDecodedPack(poseGateDocument()));
    expect([c.idle, c.lie_down, c.sleep, c.get_up].map((a) => a.length)).toEqual([
      121, 46, 151, 46,
    ]);
  }, 60_000);
});
