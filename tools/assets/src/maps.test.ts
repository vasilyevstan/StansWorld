import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import {
  type MapStats,
  type RgbaImage,
  checkMapStats as checkStats,
  decodePng,
  imageSha256,
  mapStats,
  sha256Hex,
} from './maps';
import type { MapSlot } from './materials';

/** The gate with the subject spelled the way the build reports it: a material. */
const checkMapStats = (material: string, slot: MapSlot, stats: MapStats) =>
  checkStats(`material "${material}"`, slot, stats);

/** An image whose pixel (x, y) comes from `pixel`. */
function image(
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number],
): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      data.set([r, g, b, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

const flat = (r: number, g: number, b: number) => image(16, 16, () => [r, g, b]);

describe('decodePng', () => {
  it('reads back the size and the pixels of what pngjs wrote, from plain bytes', () => {
    const source = image(4, 2, (x, y) => [x * 60, y * 100, 7]);
    const png = new PNG({ width: 4, height: 2 });
    png.data = Buffer.from(source.data);
    // optimise hands over bytes read from disk as a plain Uint8Array, not a Buffer
    const decoded = decodePng(new Uint8Array(PNG.sync.write(png, { colorType: 6 })));
    expect(decoded.width).toBe(4);
    expect(decoded.height).toBe(2);
    expect(Array.from(decoded.data)).toEqual(Array.from(source.data));
  });

  it('returns 8-bit RGBA whatever the PNG stores, because mapStats reads four bytes per pixel', () => {
    const grey = new PNG({ width: 2, height: 1 });
    grey.data = Buffer.from([0, 0, 0, 255, 200, 200, 200, 255]);
    const greyBytes = PNG.sync.write(grey, {
      colorType: 0,
      inputColorType: 6,
      inputHasAlpha: true,
    });
    expect(Array.from(decodePng(new Uint8Array(greyBytes)).data)).toEqual([
      0, 0, 0, 255, 200, 200, 200, 255,
    ]);

    // Multiples of 257, so the result does not depend on how a 16-bit value is rounded down
    const deep = new PNG({ width: 2, height: 1 });
    deep.data = Buffer.from(
      new Uint16Array([0, 0x8080, 0xffff, 0xffff, 0x1010, 0xffff, 0, 0x8080]).buffer,
    );
    const deepBytes = PNG.sync.write(deep, {
      bitDepth: 16,
      colorType: 6,
      inputColorType: 6,
      inputHasAlpha: true,
    });
    expect(Array.from(decodePng(new Uint8Array(deepBytes)).data)).toEqual([
      0, 128, 255, 255, 16, 255, 0, 128,
    ]);
  });

  it('refuses bytes that are not a PNG', () => {
    expect(() => decodePng(new Uint8Array([1, 2, 3]))).toThrow();
  });
});

describe('hashes', () => {
  it('sha256Hex matches the known digest of "abc"', () => {
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('imageSha256 depends on the pixels and on the size, not only on the bytes', () => {
    const a = image(4, 4, (x) => [x, 0, 0]);
    const reshaped: RgbaImage = { width: 8, height: 2, data: a.data };
    const touched = image(4, 4, (x, y) => [x, x === 3 && y === 3 ? 1 : 0, 0]);
    expect(imageSha256(a)).toBe(imageSha256(image(4, 4, (x) => [x, 0, 0])));
    expect(imageSha256(reshaped)).not.toBe(imageSha256(a));
    expect(imageSha256(touched)).not.toBe(imageSha256(a));
  });

  it('imageSha256 hashes width and height as 32-bit little-endian numbers, then the pixels', () => {
    // The record stores this hash, so the layout is a contract. SHA-256 of the bytes
    // 02 00 00 00 | 01 00 00 00 | 01 02 03 04 05 06 07 08, taken with Python's hashlib.
    const pixels: RgbaImage = {
      width: 2,
      height: 1,
      data: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
    };
    expect(imageSha256(pixels)).toBe(
      '5edafcdc512a3bd9296c32e7db7bcbfbc5f83c87a1909702fa0f20a67f27341f',
    );
  });
});

describe('mapStats', () => {
  it('reports no spread for a flat image', () => {
    expect(mapStats(flat(128, 128, 255))).toEqual({ std: [0, 0, 0], coverage: [1, 1, 1] });
  });

  it('measures a black and white split', () => {
    const half = image(16, 16, (x) => (x < 8 ? [0, 0, 0] : [255, 255, 255]));
    expect(mapStats(half)).toEqual({ std: [127.5, 127.5, 127.5], coverage: [0.5, 0.5, 0.5] });
  });

  it('rounds the spread to 0.001 and the coverage to 0.00001, and counts 128 but not 127', () => {
    // R 0,0,255 / G 0,0,1 / B 128,127,127; expected values from Python's statistics.pstdev
    const pixels = [
      [0, 0, 128],
      [0, 0, 127],
      [255, 1, 127],
    ] as const;
    const three = image(3, 1, (x) => [...pixels[x]]);
    expect(mapStats(three)).toEqual({
      std: [120.208, 0.471, 0.471],
      coverage: [0.33333, 0, 0.33333],
    });
  });
});

describe('G8 map content', () => {
  const noisy = image(16, 16, (x, y) => [(x * 16) % 256, (y * 16) % 256, 128]);

  it('passes maps that vary', () => {
    for (const slot of ['baseColor', 'normal', 'orm'] as const) {
      expect(checkMapStats('mat_a', slot, mapStats(noisy))).toEqual([]);
    }
  });

  it('fails a blank baseColor and a flat normal map', () => {
    expect(checkMapStats('mat_a', 'baseColor', mapStats(flat(200, 200, 200)))).toEqual([
      'material "mat_a": baseColor map is blank (standard deviation 0, at least 2 required)',
    ]);
    expect(checkMapStats('mat_a', 'normal', mapStats(flat(128, 128, 255)))).toEqual([
      'material "mat_a": normal map is blank (standard deviation 0, at least 2 required)',
    ]);
  });

  it('draws the blank line at a standard deviation of 2 (false-positive control)', () => {
    const split = (low: number, high: number) =>
      image(16, 16, (x) => (x < 8 ? [low, low, low] : [high, high, high]));
    expect(checkMapStats('mat_a', 'orm', mapStats(split(100, 104)))).toEqual([]);
    expect(checkMapStats('mat_a', 'orm', mapStats(split(100, 103)))).toHaveLength(1);
  });

  it('passes a map in which only one channel varies', () => {
    const ao = image(16, 16, (x) => [x * 16, 128, 0]);
    expect(checkMapStats('mat_a', 'orm', mapStats(ao))).toEqual([]);
  });

  describe('tint mask', () => {
    const mask = (r: number, g: number, b: number) =>
      image(1000, 1, (x) => [x < r ? 255 : 0, x < g ? 255 : 0, x < b ? 255 : 0]);

    it('passes when every channel covers the texture', () => {
      expect(checkMapStats('mat_a', 'tintMask', mapStats(mask(300, 200, 100)))).toEqual([]);
    });

    it('fails an empty channel and names it', () => {
      expect(checkMapStats('mat_a', 'tintMask', mapStats(mask(300, 0, 100)))).toEqual([
        'material "mat_a": tintMask channel G is empty (0.00% coverage, at least 0.5% required)',
      ]);
    });

    it('fails a blank mask on every channel', () => {
      expect(checkMapStats('mat_a', 'tintMask', mapStats(mask(0, 0, 0)))).toEqual(
        ['R', 'G', 'B'].map(
          (channel) =>
            `material "mat_a": tintMask channel ${channel} is empty (0.00% coverage, at least 0.5% required)`,
        ),
      );
    });

    it('draws the line at 0.5% coverage (false-positive control)', () => {
      expect(checkMapStats('mat_a', 'tintMask', mapStats(mask(5, 5, 5)))).toEqual([]);
      expect(checkMapStats('mat_a', 'tintMask', mapStats(mask(4, 5, 5)))).toEqual([
        'material "mat_a": tintMask channel R is empty (0.40% coverage, at least 0.5% required)',
      ]);
    });
  });
});
