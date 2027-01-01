import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { PNG } from 'pngjs';
import type { RgbaImage } from './maps';
import type { MapSlot } from './materials';
import { ktxInstallDir } from './paths';

const run = promisify(execFile);

export type TextureSlot = MapSlot;

interface SlotEncoding {
  srgb: boolean;
  codec: 'basis-lz' | 'uastc';
  extra: string[];
}

// ETC1S (small) for colour and masks, UASTC (accurate) for normals. Normals keep plain RGB = XYZ;
// `--normal-mode` would store X in RGB and Y in alpha, which a standard material cannot sample.
export const SLOT_ENCODING: Record<TextureSlot, SlotEncoding> = {
  baseColor: { srgb: true, codec: 'basis-lz', extra: ['--clevel', '2', '--qlevel', '160'] },
  normal: {
    srgb: false,
    codec: 'uastc',
    extra: ['--uastc-quality', '2', '--zstd', '18', '--normalize'],
  },
  orm: { srgb: false, codec: 'basis-lz', extra: ['--clevel', '2', '--qlevel', '160'] },
  tintMask: { srgb: false, codec: 'basis-lz', extra: ['--clevel', '2', '--qlevel', '192'] },
};

/**
 * `--testrun` asks the tool for deterministic output; the arm64 4.4.2 build gives equal bytes for
 * equal input either way, and `ktx.local.test.ts` checks that. It is an option of `create`. A PNG
 * carries no transfer function, so `--assign-tf` states it: the bytes of a data map (normal, ORM,
 * mask) must reach the GPU unchanged, not be converted from sRGB.
 */
export function ktxArguments(slot: TextureSlot, input: string, output: string): string[] {
  const encoding = SLOT_ENCODING[slot];
  return [
    'create',
    '--testrun',
    '--format',
    encoding.srgb ? 'R8G8B8A8_SRGB' : 'R8G8B8A8_UNORM',
    '--assign-tf',
    encoding.srgb ? 'srgb' : 'linear',
    '--encode',
    encoding.codec,
    ...encoding.extra,
    '--generate-mipmap',
    input,
    output,
  ];
}

export function ktxBinary(): string {
  return process.env.KTX_BIN || path.join(ktxInstallDir, 'bin/ktx');
}

export async function encodeKtx2(
  image: RgbaImage,
  slot: TextureSlot,
  workDir: string,
): Promise<Uint8Array> {
  const dir = await mkdtemp(path.join(workDir, 'ktx-'));
  try {
    const input = path.join(dir, 'in.png');
    const output = path.join(dir, 'out.ktx2');
    const png = new PNG({ width: image.width, height: image.height });
    png.data = Buffer.from(image.data);
    await writeFile(input, PNG.sync.write(png, { colorType: 6 }));
    try {
      await run(ktxBinary(), ktxArguments(slot, input, output));
    } catch (error) {
      const detail = (error as { stderr?: string }).stderr || String(error);
      throw new Error(
        `ktx failed for a ${slot} texture (run "npm run assets:setup" first): ${detail}`,
        { cause: error },
      );
    }
    return new Uint8Array(await readFile(output));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
