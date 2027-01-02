// G6's pixel measures: what a rendered band looks like, judged without knowing how it was drawn.
// The inputs are two passes of the same view: the flat pass (ink and strip coverage, no light) and the
// lit pass (the colours as the scene shows them).

export const LETTERS = 8;
// WCAG 2.x asks 3:1 of large text and of graphical objects; the band is both.
export const CONTRAST_FLOOR = 3;
// A letter shorter than this cannot be read on a screen (the plan's 6 px).
export const HEIGHT_FLOOR_PX = 6;

export interface BandImage {
  width: number;
  height: number;
  // 0..255 each, one byte per pixel: the letters and the whole strip.
  ink: Uint8Array;
  strip: Uint8Array;
  // RGBA, 8 bits, the lit pass.
  lit: Uint8Array;
}

export interface BandMeasure {
  inkPx: number;
  stripPx: number;
  // The extent of a letter across the text, in pixels (the 90th percentile of the columns along the text).
  heightPx: number;
  // The extent of the text along itself, in pixels.
  lengthPx: number;
  // Pixels per letter along the text.
  pitchPx: number;
  // Relative luminance ratio of the ink to the strip it sits on, at least 1.
  contrast: number;
  // Direction of the text on the screen, degrees.
  angleDeg: number;
}

export interface BandLimits {
  heightPx: number;
  pitchPx: number;
  contrast: number;
}

export function measureBand(_image: BandImage): BandMeasure {
  throw new Error('not implemented');
}

export function judgeBand(_measure: BandMeasure, _limits: BandLimits, _label: string): string[] {
  throw new Error('not implemented');
}

export interface ScanPoint {
  azimuthDeg: number;
  measure: BandMeasure;
}

// The contiguous run of azimuths, round the best one, at which the band passes: its two ends and its width.
export function legibleCone(
  _scan: readonly ScanPoint[],
  _limits: BandLimits,
): { fromDeg: number; toDeg: number; widthDeg: number } {
  throw new Error('not implemented');
}

// The distance at which a letter of `heightPx` at `distanceM` falls to `floorPx`.
export function distanceAtFloor(_heightPx: number, _distanceM: number, _floorPx: number): number {
  throw new Error('not implemented');
}
