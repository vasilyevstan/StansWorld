import { SLEEP_BAND_JOINT, type BandSpec } from '../../../../packages/characters/src/sleepBand';

// Kept apart from band.ts so the browser test reads it without the catalogue and the decoder.

// The pose the runtime band is judged in: the head joint's bind-to-posed matrix at frame 0 of the
// `sleep` clip, as numbers (glTF column-major, the pack's axes), read from the pack built at
// d32d791 by `assets:build cosmonaut`. `assets:verify` derives it again from the real pack.
export const BAND_POSE = {
  clip: 'sleep',
  seconds: 0,
  joint: SLEEP_BAND_JOINT,
  bindToPosed: [
    -0.016941, -0.999848, -0.004223, 0, 0.970156, -0.01746, 0.24185, 0, -0.241887, 0, 0.970304, 0,
    -0.383539, 0.254954, -0.127402, 1,
  ] as readonly number[],
};

// The copy's outward normal in the posed frame: the direction of the camera that faces it.
export function copyNormal(
  skin: ArrayLike<number>,
  spec: BandSpec,
  copy: number,
): [number, number, number] {
  const a = (spec.copies[copy].centreDeg * Math.PI) / 180;
  const x = Math.sin(a);
  const z = Math.cos(a);
  const v: [number, number, number] = [
    skin[0] * x + skin[8] * z,
    skin[1] * x + skin[9] * z,
    skin[2] * x + skin[10] * z,
  ];
  const n = Math.hypot(...v) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
}
