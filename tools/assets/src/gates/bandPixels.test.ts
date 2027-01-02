import { describe, expect, it } from 'vitest';
import {
  CONTRAST_FLOOR,
  HEIGHT_FLOOR_PX,
  distanceAtFloor,
  judgeBand,
  legibleCone,
  measureBand,
  type BandImage,
  type BandLimits,
  type BandMeasure,
} from './bandPixels';

const BACK: [number, number, number] = [47, 111, 189];
const INK: [number, number, number] = [201, 210, 217];

interface Drawing {
  size?: number;
  letterPx: number;
  pitchPx: number;
  // The text runs down the screen; the letters are `letterPx` wide across it.
  slantDeg?: number;
  letters?: number;
  ink?: [number, number, number];
  speck?: boolean;
}

// Eight blocks one above the other, each `letterPx` across and `pitchPx - 1` along, on a strip behind them.
function draw(d: Drawing): BandImage {
  const size = d.size ?? 96;
  const ink = new Uint8Array(size * size);
  const strip = new Uint8Array(size * size);
  const lit = new Uint8Array(size * size * 4);
  const slant = Math.tan(((d.slantDeg ?? 0) * Math.PI) / 180);
  const n = d.letters ?? 8;
  const top = 10;
  const length = n * d.pitchPx;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const along = y - top;
      const across = x - (size - d.letterPx) / 2 - slant * along;
      const onStrip =
        along >= -1 && along < length + 1 && Math.abs(across - d.letterPx / 2) < d.letterPx / 2 + 2;
      const inCell = along >= 0 && along < length && along % d.pitchPx < d.pitchPx - 1;
      const onInk = onStrip && inCell && across >= 0 && across < d.letterPx;
      const at = y * size + x;
      strip[at] = onStrip ? 255 : 0;
      ink[at] = onInk ? 255 : 0;
      const c = onInk ? (d.ink ?? INK) : onStrip ? BACK : [120, 160, 90];
      lit.set([c[0], c[1], c[2], 255], at * 4);
    }
  }
  if (d.speck) {
    ink[size * size - 1] = 255;
    strip[size * size - 1] = 255;
  }
  return { width: size, height: size, ink, strip, lit };
}

const limits: BandLimits = { heightPx: 6, pitchPx: 4, contrast: 3 };
const measure = (over: Partial<BandMeasure> = {}): BandMeasure => ({
  inkPx: 400,
  stripPx: 900,
  heightPx: 7.7,
  lengthPx: 40,
  pitchPx: 5,
  contrast: 3.3,
  angleDeg: 90,
  ...over,
});

describe('measureBand', () => {
  it('reads the letter height across the text, whichever way the text runs', () => {
    expect(measureBand(draw({ letterPx: 7, pitchPx: 5 })).heightPx).toBeCloseTo(7, 0);
    expect(measureBand(draw({ letterPx: 13, pitchPx: 5 })).heightPx).toBeCloseTo(13, 0);
    expect(measureBand(draw({ letterPx: 7, pitchPx: 5, slantDeg: 5 })).heightPx).toBeGreaterThan(
      6.5,
    );
    expect(measureBand(draw({ letterPx: 7, pitchPx: 5, slantDeg: 5 })).heightPx).toBeLessThan(8);
  });

  it('reads the length along the text and the pitch per letter, gaps merged or not', () => {
    const m = measureBand(draw({ letterPx: 7, pitchPx: 5 }));
    expect(m.lengthPx).toBeGreaterThan(38);
    expect(m.lengthPx).toBeLessThan(41);
    expect(m.pitchPx).toBeCloseTo(m.lengthPx / 8, 6);
    const merged = measureBand(draw({ letterPx: 7, pitchPx: 2 }));
    expect(merged.lengthPx).toBeGreaterThan(14);
    expect(merged.lengthPx).toBeLessThan(16);
  });

  it('finds the direction of the text', () => {
    expect(Math.abs(measureBand(draw({ letterPx: 7, pitchPx: 5 })).angleDeg % 180)).toBeCloseTo(
      90,
      0,
    );
  });

  it('ignores a stray pixel far from the text', () => {
    const clean = measureBand(draw({ letterPx: 7, pitchPx: 5 }));
    const noisy = measureBand(draw({ letterPx: 7, pitchPx: 5, speck: true }));
    expect(noisy.lengthPx).toBeCloseTo(clean.lengthPx, 0);
    expect(noisy.heightPx).toBeCloseTo(clean.heightPx, 0);
  });

  it('reads the contrast of the ink on the strip, as a luminance ratio', () => {
    expect(measureBand(draw({ letterPx: 7, pitchPx: 5 })).contrast).toBeGreaterThan(3);
    expect(measureBand(draw({ letterPx: 7, pitchPx: 5 })).contrast).toBeLessThan(3.8);
    expect(measureBand(draw({ letterPx: 7, pitchPx: 5, ink: BACK })).contrast).toBeCloseTo(1, 3);
    const dark = measureBand(draw({ letterPx: 7, pitchPx: 5, ink: [10, 20, 40] })).contrast;
    expect(dark).toBeGreaterThan(1.2);
  });

  it('reads nothing from an image with no ink', () => {
    const empty = draw({ letterPx: 7, pitchPx: 5, letters: 0 });
    const m = measureBand(empty);
    expect([m.inkPx, m.heightPx, m.lengthPx, m.pitchPx]).toEqual([0, 0, 0, 0]);
    expect(m.contrast).toBe(1);
  });
});

describe('judgeBand', () => {
  it('passes a band at every limit and fails each measure on its own', () => {
    expect(judgeBand(measure(), limits, 'x')).toEqual([]);
    expect(judgeBand(measure({ heightPx: 5.9 }), limits, 'x').join(' ')).toMatch(/height/);
    expect(judgeBand(measure({ pitchPx: 3.9 }), limits, 'x').join(' ')).toMatch(/pitch|width/);
    expect(judgeBand(measure({ contrast: 2.9 }), limits, 'x').join(' ')).toMatch(/contrast/);
    expect(
      judgeBand(measure({ inkPx: 0, heightPx: 0, pitchPx: 0, lengthPx: 0 }), limits, 'x').length,
    ).toBeGreaterThan(0);
  });

  it('names the view it judged', () => {
    expect(judgeBand(measure({ heightPx: 1 }), limits, 'scale 0.75 day').join(' ')).toMatch(
      /scale 0\.75 day/,
    );
  });

  it('uses the named floors', () => {
    expect(HEIGHT_FLOOR_PX).toBe(6);
    expect(CONTRAST_FLOOR).toBe(3);
  });

  it('passes a measure exactly at the height floor', () => {
    expect(judgeBand(measure({ heightPx: limits.heightPx }), limits, 'x')).toEqual([]);
  });
});

describe('measureBand, thin strokes and joins', () => {
  it('takes the colour of the cores of the letters, not of their blended edges', () => {
    const image = draw({ letterPx: 9, pitchPx: 6 });
    for (let at = 0; at < image.ink.length; at++) {
      if (image.ink[at] > 0 && (at % 96) + Math.floor(at / 96) > 0 && (at % 96) % 5 < 3) {
        image.lit.set([BACK[0], BACK[1], BACK[2], 255], at * 4);
      }
    }
    expect(measureBand(image).contrast).toBeGreaterThan(2.5);
  });

  it('ignores one tall spike among many columns when it reads the letter height', () => {
    const image = draw({ letterPx: 7, pitchPx: 5 });
    const y = 10 + 2;
    for (let x = 0; x < 96; x++) {
      if (x > 60 && x < 70) image.ink[y * 96 + x] = 255;
    }
    expect(measureBand(image).heightPx).toBeLessThan(9);
  });

  it('joins ink that touches only at a corner', () => {
    const size = 40;
    const ink = new Uint8Array(size * size);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) ink[y * size + x] = 255;
    for (let i = 0; i < 12; i++) ink[(10 + i) * size + 10 + i] = 255;
    const image: BandImage = {
      width: size,
      height: size,
      ink,
      strip: new Uint8Array(size * size),
      lit: new Uint8Array(size * size * 4),
    };
    expect(measureBand(image).inkPx).toBe(112);
  });

  it('counts strip pixels that are half covered too', () => {
    const size = 20;
    const strip = new Uint8Array(size * size);
    strip.fill(200, 0, 50);
    const image: BandImage = {
      width: size,
      height: size,
      ink: new Uint8Array(size * size),
      strip,
      lit: new Uint8Array(size * size * 4),
    };
    expect(measureBand(image).stripPx).toBe(50);
  });
});

describe('legibleCone', () => {
  const scan = (
    pass: (az: number) => boolean,
    best = 200,
  ): { azimuthDeg: number; measure: BandMeasure }[] =>
    Array.from({ length: 72 }, (_, i) => {
      const az = i * 5;
      const ok = pass(az);
      return {
        azimuthDeg: az,
        measure: measure({
          heightPx: ok ? 7.7 - Math.min(Math.abs(az - best), 360 - Math.abs(az - best)) * 0.01 : 2,
          pitchPx: ok ? 5 : 1,
        }),
      };
    });

  it('is the passing run round the best azimuth, its ends and its width', () => {
    const cone = legibleCone(
      scan((az) => az >= 165 && az <= 235),
      limits,
    );
    expect(cone.fromDeg).toBe(165);
    expect(cone.toDeg).toBe(235);
    expect(cone.widthDeg).toBe(75);
  });

  it('does not join a second run that does not touch the first, and wraps round north', () => {
    const cone = legibleCone(
      scan((az) => (az >= 165 && az <= 235) || az >= 300 || az <= 5),
      limits,
    );
    expect(cone.widthDeg).toBe(75);
    const wrap = legibleCone(
      scan((az) => az >= 340 || az <= 20, 0),
      limits,
    );
    expect(wrap.widthDeg).toBe(45);
    expect(wrap.fromDeg).toBe(340);
    expect(wrap.toDeg).toBe(20);
  });

  it('needs the letter pitch as well as the height', () => {
    const cone = legibleCone(
      scan((az) => az >= 165 && az <= 235).map((p) => ({
        ...p,
        measure: { ...p.measure, heightPx: 7.7, pitchPx: p.azimuthDeg <= 200 ? 5 : 1 },
      })),
      limits,
    );
    expect(cone.toDeg).toBe(200);
  });

  it('is zero wide when nothing passes', () => {
    expect(
      legibleCone(
        scan(() => false),
        limits,
      ).widthDeg,
    ).toBe(0);
  });
});

describe('distanceAtFloor', () => {
  it('scales the distance by the height over the floor', () => {
    expect(distanceAtFloor(7.7, 6, 6)).toBeCloseTo(7.7, 6);
    expect(distanceAtFloor(10.3, 6, 6)).toBeCloseTo(10.3, 6);
    expect(distanceAtFloor(0, 6, 6)).toBe(0);
  });
});
