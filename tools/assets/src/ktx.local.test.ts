import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inspectKtx2 } from './format';
import { encodeKtx2, ktxArguments, ktxBinary } from './ktx';
import { type RgbaImage, decodePng } from './maps';
import type { MapSlot } from './materials';
import { readBuildEnvironment } from './scratch';

const run = promisify(execFile);
const { scratchDir } = readBuildEnvironment();

// The real `ktx` binary is installed by `npm run assets:setup`; CI does not have it, so these
// tests run on a machine that can build assets and are skipped elsewhere.
const available = existsSync(ktxBinary()) && existsSync(scratchDir);

const SIZE = 64;

function image(pixel: (x: number, y: number) => number[]): RgbaImage {
  const data = new Uint8Array(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const [r, g, b] = pixel(x, y);
      data.set([r, g, b, 255].map(Math.round), (y * SIZE + x) * 4);
    }
  }
  return { width: SIZE, height: SIZE, data };
}

/** A tangent-space normal of unit length, stored as colour. */
function normal(x: number, y: number): number[] {
  const tiltX = Math.sin(x / 6) * 0.6;
  const tiltY = Math.cos(y / 6) * 0.6;
  const length = Math.hypot(tiltX, tiltY, 1);
  return [tiltX, tiltY, 1].map((v) => (v / length / 2 + 0.5) * 255);
}

// Smooth gradients, so the only thing that can make the error large is a wrong transfer function.
const SAMPLES: Record<MapSlot, RgbaImage> = {
  baseColor: image((x, y) => [90 + 2 * x, 110 + 1.4 * y, 150 + 30 * Math.sin(x / 5) ** 2]),
  normal: image(normal),
  orm: image((x, y) => [255 - 1.4 * y, 120 + 1.5 * x, 0]),
  tintMask: image((x, y) => [
    x < 32 && y < 32 ? 255 : 0,
    x >= 32 && y < 32 ? 255 : 0,
    y >= 32 ? 255 : 0,
  ]),
};

/** Mean absolute difference per 8-bit channel, worst of R, G and B. */
function meanError(a: RgbaImage, b: RgbaImage): number {
  expect([b.width, b.height]).toEqual([a.width, a.height]);
  const sums = [0, 0, 0];
  for (let i = 0; i < a.width * a.height; i++) {
    for (let c = 0; c < 3; c++) sums[c] += Math.abs(a.data[i * 4 + c] - b.data[i * 4 + c]);
  }
  return Math.max(...sums) / (a.width * a.height);
}

// Measured on these samples with a margin; a sRGB-to-linear mix-up measures 40 or more.
const TOLERANCE: Record<MapSlot, number> = { baseColor: 6, normal: 3, orm: 3, tintMask: 2 };

describe.skipIf(!available)('the real ktx encoder', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(path.join(scratchDir, 'ktx-test-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Level 0 of a KTX2 file, decoded back to RGBA8 by the tool itself. */
  async function decode(ktx2: Uint8Array, name: string): Promise<RgbaImage> {
    const input = path.join(dir, `${name}.ktx2`);
    const output = path.join(dir, `${name}.png`);
    await writeFile(input, ktx2);
    await run(ktxBinary(), ['extract', '--level', '0', '--transcode', 'rgba8', input, output]);
    return decodePng(new Uint8Array(await readFile(output)));
  }

  const slots = Object.keys(SAMPLES) as MapSlot[];

  it.each(slots)(
    '%s: a valid Basis file with the right colour space and a full mip chain',
    async (slot) => {
      const bytes = await encodeKtx2(SAMPLES[slot], slot, dir);
      const { info, findings } = inspectKtx2(bytes);
      expect(findings).toEqual([]);
      expect(info).toEqual({
        width: SIZE,
        height: SIZE,
        levels: 7,
        model: slot === 'normal' ? 'uastc' : 'etc1s',
        transfer: slot === 'baseColor' ? 'srgb' : 'linear',
      });
    },
  );

  it.each(slots)('%s: the same image gives the same bytes', async (slot) => {
    const [first, second] = await Promise.all([
      encodeKtx2(SAMPLES[slot], slot, dir),
      encodeKtx2(SAMPLES[slot], slot, dir),
    ]);
    expect(Buffer.compare(first, second)).toBe(0);
  });

  it.each(slots)('%s: decoding returns the source values', async (slot) => {
    const decoded = await decode(await encodeKtx2(SAMPLES[slot], slot, dir), `round-${slot}`);
    expect(meanError(SAMPLES[slot], decoded)).toBeLessThanOrEqual(TOLERANCE[slot]);
  });

  it('a data map encoded without an explicit transfer function is converted from sRGB (negative control)', async () => {
    const source = path.join(dir, 'orm-source.png');
    const png = new PNG({ width: SIZE, height: SIZE });
    png.data = Buffer.from(SAMPLES.orm.data);
    await writeFile(source, PNG.sync.write(png, { colorType: 6 }));
    const output = path.join(dir, 'orm-no-tf.ktx2');
    const args = ktxArguments('orm', source, output);
    args.splice(args.indexOf('--assign-tf'), 2);
    await run(ktxBinary(), args);

    const decoded = await decode(new Uint8Array(await readFile(output)), 'round-orm-no-tf');
    expect(meanError(SAMPLES.orm, decoded)).toBeGreaterThan(TOLERANCE.orm * 5);
  });
});
