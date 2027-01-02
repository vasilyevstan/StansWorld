import type { DecodedPack } from '../decodedPack';
import { EyeProbe, PIXEL_FLOOR, fractions } from './poseEyes';
import { clipFrames } from './poseMeasure';

/**
 * Gate 6 (L62): how much of each eye a viewer sees, from a z-buffer of the posed lod0 meshes, as a
 * fraction of the same view's open reference (idle frame 0). The worst of five views and both eyes.
 */
export const EYE_LIMITS = {
  /** C1: sleep, the last lie_down frame and the first get_up frame. */
  closed: 0.079,
  /** C2: a frame below this shows lid movement (frames that equal the reference read exactly 1). */
  blinkBelow: 0.99,
  blinkMin: 3,
  blinkMax: 15,
  blinkDeepest: 0.3,
  /** C3: points, against the running minimum (lie_down) or maximum (get_up). */
  monotone: 0.02,
  /** C4: open pixels of the reference per view. */
  pixelFloor: PIXEL_FLOOR,
} as const;

export interface EyeCurves {
  /** Closed-max per frame (fraction of the open reference) of each clip. */
  idle: number[];
  lie_down: number[];
  sleep: number[];
  get_up: number[];
  /** Open pixels of every view and eye at idle frame 0. */
  referencePixels: number[];
  /** Views whose reference was under the floor and so were not judged. */
  skipped: number;
}

const percent = (v: number): string => `${(v * 100).toFixed(2)} %`;

/** The judge of C1 to C4 over the per-frame curves: the one function that holds the limits. */
export function judgeEyeCurves(curves: EyeCurves): string[] {
  const out: string[] = [];
  const L = EYE_LIMITS;
  for (const clip of ['idle', 'lie_down', 'sleep', 'get_up'] as const)
    if (curves[clip].length === 0) out.push(`gate 6: the ${clip} curve has no frames`);
  if (out.length > 0) return out;

  const closed = (label: string, frame: number, value: number) => {
    if (!(value <= L.closed))
      out.push(
        `gate 6: closed, ${label} frame ${frame} shows ${percent(value)} of the eye, at most ${percent(L.closed)}`,
      );
  };
  curves.sleep.forEach((v, f) => closed('sleep', f, v));
  closed('lie_down', curves.lie_down.length - 1, curves.lie_down[curves.lie_down.length - 1]);
  closed('get_up', 0, curves.get_up[0]);

  const runs: { start: number; length: number }[] = [];
  curves.idle.forEach((v, f) => {
    if (!(v < L.blinkBelow)) return;
    const last = runs[runs.length - 1];
    if (last && last.start + last.length === f) last.length++;
    else runs.push({ start: f, length: 1 });
  });
  if (runs.length === 0) out.push('gate 6: blink, idle never moves a lid');
  for (const run of runs)
    if (run.length < L.blinkMin || run.length > L.blinkMax)
      out.push(
        `gate 6: blink, idle run from frame ${run.start} is ${run.length} frames, ${L.blinkMin} to ${L.blinkMax}`,
      );
  const deepest = Math.min(...curves.idle);
  if (!(deepest <= L.blinkDeepest))
    out.push(
      `gate 6: blink, the deepest idle frame shows ${percent(deepest)}, at most ${percent(L.blinkDeepest)}`,
    );

  let lowest = Number.POSITIVE_INFINITY;
  curves.lie_down.forEach((v, f) => {
    lowest = Math.min(lowest, v);
    if (!(v - lowest <= L.monotone + 1e-9))
      out.push(
        `gate 6: lie_down frame ${f} rises ${percent(v - lowest)} above its running minimum, at most ${percent(L.monotone)}`,
      );
  });
  let highest = Number.NEGATIVE_INFINITY;
  curves.get_up.forEach((v, f) => {
    highest = Math.max(highest, v);
    if (!(highest - v <= L.monotone + 1e-9))
      out.push(
        `gate 6: get_up frame ${f} falls ${percent(highest - v)} below its running maximum, at most ${percent(L.monotone)}`,
      );
  });

  for (const pixels of curves.referencePixels)
    if (!(pixels >= L.pixelFloor))
      out.push(`gate 6: a reference view shows ${pixels} open pixels, at least ${L.pixelFloor}`);
  if (curves.skipped !== 0)
    out.push(`gate 6: ${curves.skipped} reference views skipped, expected 0`);
  return out;
}

/** The per-frame curves of the four clips on the lod0 band. */
export function measureEyeCurves(pack: DecodedPack): EyeCurves {
  const probe = new EyeProbe(pack);
  const reference = probe.measure('idle', 0);
  const curve = (clip: string): number[] => {
    const out: number[] = [];
    for (let f = 0; f <= clipFrames(pack, clip); f++)
      out.push(fractions(probe.measure(clip, f), reference).closed);
    return out;
  };
  return {
    idle: curve('idle'),
    lie_down: curve('lie_down'),
    sleep: curve('sleep'),
    get_up: curve('get_up'),
    referencePixels: reference.map((view) => view.visible),
    skipped: fractions(reference, reference).skipped,
  };
}

export function checkEyes(pack: DecodedPack): string[] {
  let curves: EyeCurves;
  try {
    curves = measureEyeCurves(pack);
  } catch (error) {
    return [(error as Error).message];
  }
  return judgeEyeCurves(curves);
}
