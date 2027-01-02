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
  // Direction of the text on the screen, degrees in [0, 180].
  angleDeg: number;
}

export interface BandLimits {
  heightPx: number;
  pitchPx: number;
  contrast: number;
}

const ON = 128;
const SURE = 230;
const OFF = 10;
// A piece of ink smaller than this share of the largest is a speck, not a letter.
const SPECK_SHARE = 0.1;

const linear = (byte: number): number => {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

const luminance = (lit: Uint8Array, at: number): number =>
  0.2126 * linear(lit[at * 4]) +
  0.7152 * linear(lit[at * 4 + 1]) +
  0.0722 * linear(lit[at * 4 + 2]);

// The pixels of the connected pieces (8 neighbours) of the ink that are not specks.
function letterPixels(image: BandImage): number[] {
  const { width, height, ink } = image;
  const label = new Int32Array(width * height).fill(-1);
  const pieces: number[][] = [];
  for (let start = 0; start < ink.length; start++) {
    if (ink[start] < ON || label[start] >= 0) continue;
    const piece: number[] = [];
    const stack = [start];
    label[start] = pieces.length;
    while (stack.length > 0) {
      const at = stack.pop() as number;
      piece.push(at);
      const x = at % width;
      const y = (at - x) / width;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const next = ny * width + nx;
          if (ink[next] < ON || label[next] >= 0) continue;
          label[next] = pieces.length;
          stack.push(next);
        }
      }
    }
    pieces.push(piece);
  }
  const largest = Math.max(0, ...pieces.map((piece) => piece.length));
  return pieces.filter((piece) => piece.length >= SPECK_SHARE * largest).flat();
}

export function measureBand(image: BandImage): BandMeasure {
  const { width, ink, strip, lit } = image;
  const pixels = letterPixels(image);
  let stripPx = 0;
  for (let i = 0; i < strip.length; i++) if (strip[i] >= ON) stripPx++;
  if (pixels.length === 0) {
    return { inkPx: 0, stripPx, heightPx: 0, lengthPx: 0, pitchPx: 0, contrast: 1, angleDeg: 0 };
  }

  // The text's axis is the principal axis of its pixels.
  let mx = 0;
  let my = 0;
  for (const at of pixels) {
    mx += at % width;
    my += Math.floor(at / width);
  }
  mx /= pixels.length;
  my /= pixels.length;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const at of pixels) {
    const dx = (at % width) - mx;
    const dy = Math.floor(at / width) - my;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  let ax = Math.cos(theta);
  let ay = Math.sin(theta);
  if (ay < 0 || (ay === 0 && ax < 0)) {
    ax = -ax;
    ay = -ay;
  }

  // Along the text in 1 px bins; across it, the extent of the ink of each bin.
  const bins = new Map<number, { lo: number; hi: number }>();
  let tMin = Number.POSITIVE_INFINITY;
  let tMax = Number.NEGATIVE_INFINITY;
  for (const at of pixels) {
    const dx = (at % width) - mx;
    const dy = Math.floor(at / width) - my;
    const along = dx * ax + dy * ay;
    const across = -dx * ay + dy * ax;
    tMin = Math.min(tMin, along);
    tMax = Math.max(tMax, along);
    const bin = Math.floor(along);
    const entry = bins.get(bin);
    if (entry) {
      entry.lo = Math.min(entry.lo, across);
      entry.hi = Math.max(entry.hi, across);
    } else bins.set(bin, { lo: across, hi: across });
  }
  const extents = [...bins.values()].map((bin) => bin.hi - bin.lo + 1).sort((a, b) => a - b);
  const heightPx = extents[Math.min(extents.length - 1, Math.floor(extents.length * 0.9))];
  const lengthPx = tMax - tMin + 1;

  // The colour of the letters is that of their cores: the edges of a thin stroke blend with the strip.
  const lums = pixels.map((at) => luminance(lit, at)).sort((a, b) => a - b);
  const inkLum = lums[Math.min(lums.length - 1, Math.floor(lums.length * 0.9))];
  let stripSum = 0;
  let stripCount = 0;
  for (let at = 0; at < strip.length; at++) {
    if (strip[at] < SURE || ink[at] > OFF) continue;
    stripSum += luminance(lit, at);
    stripCount++;
  }
  let contrast = 1;
  if (stripCount > 0) {
    const a = inkLum + 0.05;
    const b = stripSum / stripCount + 0.05;
    contrast = Math.max(a, b) / Math.min(a, b);
  }

  return {
    inkPx: pixels.length,
    stripPx,
    heightPx,
    lengthPx,
    pitchPx: lengthPx / LETTERS,
    contrast,
    angleDeg: (Math.atan2(ay, ax) * 180) / Math.PI,
  };
}

export function judgeBand(measure: BandMeasure, limits: BandLimits, label: string): string[] {
  if (measure.inkPx === 0) return [`G6 ${label}: no letters are visible`];
  const findings: string[] = [];
  if (measure.heightPx < limits.heightPx) {
    findings.push(
      `G6 ${label}: the letter height is ${measure.heightPx.toFixed(1)} px, under ${limits.heightPx} px`,
    );
  }
  if (measure.pitchPx < limits.pitchPx) {
    findings.push(
      `G6 ${label}: the letter pitch is ${measure.pitchPx.toFixed(2)} px, under ${limits.pitchPx} px (too narrow to read)`,
    );
  }
  if (measure.contrast < limits.contrast) {
    findings.push(
      `G6 ${label}: the contrast of the letters is ${measure.contrast.toFixed(2)}:1, under ${limits.contrast}:1`,
    );
  }
  return findings;
}

export interface ScanPoint {
  azimuthDeg: number;
  measure: BandMeasure;
}

// The contiguous run of azimuths, round the best one, at which the band passes: its two ends and its width.
export function legibleCone(
  scan: readonly ScanPoint[],
  limits: BandLimits,
): { fromDeg: number; toDeg: number; widthDeg: number } {
  const n = scan.length;
  const passes = (p: ScanPoint): boolean =>
    p.measure.heightPx >= limits.heightPx && p.measure.pitchPx >= limits.pitchPx;
  let best = -1;
  for (let i = 0; i < n; i++) {
    if (passes(scan[i]) && (best < 0 || scan[i].measure.heightPx > scan[best].measure.heightPx))
      best = i;
  }
  if (best < 0) return { fromDeg: 0, toDeg: 0, widthDeg: 0 };
  let lo = best;
  let hi = best;
  while (hi - lo + 1 < n && passes(scan[(((lo - 1) % n) + n) % n])) lo--;
  while (hi - lo + 1 < n && passes(scan[(hi + 1) % n])) hi++;
  const step = n > 1 ? scan[1].azimuthDeg - scan[0].azimuthDeg : 360;
  return {
    fromDeg: scan[((lo % n) + n) % n].azimuthDeg,
    toDeg: scan[hi % n].azimuthDeg,
    widthDeg: (hi - lo + 1) * step,
  };
}

// The distance at which a letter of `heightPx` at `distanceM` falls to `floorPx`.
export function distanceAtFloor(heightPx: number, distanceM: number, floorPx: number): number {
  return (distanceM * heightPx) / floorPx;
}
