import { createHash } from 'node:crypto';
import { PNG } from 'pngjs';
import type { MapSlot } from './materials';

/** A decoded 8-bit RGBA image. */
export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export function decodePng(bytes: Uint8Array): RgbaImage {
  const png = PNG.sync.read(Buffer.from(bytes));
  return { width: png.width, height: png.height, data: new Uint8Array(png.data) };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Hash of the decoded pixels and size, so it does not depend on how a PNG was compressed. */
export function imageSha256(image: RgbaImage): string {
  const size = new Uint8Array(8);
  const view = new DataView(size.buffer);
  view.setUint32(0, image.width, true);
  view.setUint32(4, image.height, true);
  return createHash('sha256').update(size).update(image.data).digest('hex');
}

export interface MapStats {
  /** Standard deviation of the R, G and B channels on the 0 to 255 scale. */
  std: [number, number, number];
  /** Share of pixels at or above 128 in the R, G and B channels. */
  coverage: [number, number, number];
}

const round = (value: number, digits: number) => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};

/** A map whose channels all vary less than this (0 to 255 scale) is blank. */
export const MIN_MAP_STD = 2;
/** Each channel of a tint mask must cover at least this share of the texture at 128 or more. */
export const MIN_MASK_COVERAGE = 0.005;
const MASK_THRESHOLD = 128;
const CHANNELS = ['R', 'G', 'B'] as const;

export function mapStats(image: RgbaImage): MapStats {
  const pixels = image.width * image.height;
  const sum = [0, 0, 0];
  const sumSquares = [0, 0, 0];
  const high = [0, 0, 0];
  for (let i = 0; i < pixels; i++) {
    for (let c = 0; c < 3; c++) {
      const value = image.data[i * 4 + c];
      sum[c] += value;
      sumSquares[c] += value * value;
      if (value >= MASK_THRESHOLD) high[c]++;
    }
  }
  const std = sum.map((total, c) => {
    const mean = total / pixels;
    return round(Math.sqrt(Math.max(0, sumSquares[c] / pixels - mean * mean)), 3);
  }) as MapStats['std'];
  const coverage = high.map((count) => round(count / pixels, 5)) as MapStats['coverage'];
  return { std, coverage };
}

/** G8 (content): a blank map, or a tint mask with an empty channel, fails. `subject` names what is checked. */
export function checkMapStats(subject: string, slot: MapSlot, stats: MapStats): string[] {
  if (slot === 'tintMask') {
    return CHANNELS.flatMap((channel, c) =>
      stats.coverage[c] < MIN_MASK_COVERAGE
        ? [
            `${subject}: tintMask channel ${channel} is empty ` +
              `(${(stats.coverage[c] * 100).toFixed(2)}% coverage, at least ${MIN_MASK_COVERAGE * 100}% required)`,
          ]
        : [],
    );
  }
  const spread = Math.max(...stats.std);
  return spread < MIN_MAP_STD
    ? [
        `${subject}: ${slot} map is blank (standard deviation ${spread}, at least ${MIN_MAP_STD} required)`,
      ]
    : [];
}
