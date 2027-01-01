import { describe, expect, it } from 'vitest';
import { type Manifest, type TextureEntry, emptyManifest } from './manifest';
import type { MapSlot } from './materials';
import { SIZE_LIMITS, checkDuplicateAtlases, checkSizes } from './size';

const MiB = 1024 * 1024;
const SHA = '0'.repeat(64);

const withFiles = (sizes: Record<string, number>): Manifest => ({
  ...emptyManifest(),
  files: Object.fromEntries(
    Object.entries(sizes).map(([file, bytes]) => [file, { bytes, sha256: SHA }]),
  ),
});

const texture = (slot: MapSlot, source: string): TextureEntry => ({
  bytes: 1,
  sha256: SHA,
  slot,
  width: 16,
  height: 16,
  levels: 5,
  model: 'etc1s',
  sourceSha256: source.repeat(64).slice(0, 64),
  std: [10, 10, 10],
  coverage: [1, 1, 1],
});

const withTextures = (textures: Record<string, TextureEntry>): Manifest => ({
  ...emptyManifest(),
  textures,
});

describe('G1 size limits', () => {
  it('are the plan limits: 6 MiB for a file, 80 MiB for the folder', () => {
    expect(SIZE_LIMITS).toEqual({ file: 6 * MiB, total: 80 * MiB });
  });

  it('accept a file of exactly the limit and reject one byte more', () => {
    expect(checkSizes(withFiles({ 'a.bin': 6 * MiB }))).toEqual([]);
    expect(checkSizes(withFiles({ 'a.bin': 6 * MiB + 1 }))).toEqual([
      'a.bin is 6.00 MiB, over the 6.00 MiB single-file limit',
    ]);
  });

  it('accept a folder of exactly the limit and reject one byte more', () => {
    const files = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`f${i}.bin`, MiB]));
    expect(checkSizes(withFiles(files))).toEqual([]);
    expect(checkSizes(withFiles({ ...files, 'extra.bin': 1 }))).toEqual([
      'runtime assets total 80.00 MiB, over the 80.00 MiB repository limit',
    ]);
  });

  it('report the folder total even when no single file is too big', () => {
    const files = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`f${i}.bin`, 6 * MiB]));
    expect(checkSizes(withFiles(files))).toEqual([
      'runtime assets total 90.00 MiB, over the 80.00 MiB repository limit',
    ]);
  });

  it('report every oversized file and the total', () => {
    const findings = checkSizes(withFiles({ 'a.bin': 2 * MiB, 'b.bin': 3 * MiB }), {
      file: MiB,
      total: 4 * MiB,
    });
    expect(findings).toEqual([
      'a.bin is 2.00 MiB, over the 1.00 MiB single-file limit',
      'b.bin is 3.00 MiB, over the 1.00 MiB single-file limit',
      'runtime assets total 5.00 MiB, over the 4.00 MiB repository limit',
    ]);
  });

  it('pass an empty manifest', () => {
    expect(checkSizes(emptyManifest())).toEqual([]);
  });
});

describe('G1 duplicated atlases', () => {
  it('pass textures that come from different source images', () => {
    expect(
      checkDuplicateAtlases(
        withTextures({
          'tex/a.ktx2': texture('baseColor', 'a'),
          'tex/b.ktx2': texture('baseColor', 'b'),
        }),
      ),
    ).toEqual([]);
  });

  it('fail one source image encoded twice for the same slot, naming the later file', () => {
    expect(
      checkDuplicateAtlases(
        withTextures({
          'tex/b.ktx2': texture('baseColor', 'a'),
          'tex/a.ktx2': texture('baseColor', 'a'),
        }),
      ),
    ).toEqual(['tex/b.ktx2 duplicates tex/a.ktx2 (the same baseColor source image)']);
  });

  it('pass the same source image in two different slots', () => {
    expect(
      checkDuplicateAtlases(
        withTextures({
          'tex/a.ktx2': texture('baseColor', 'a'),
          'tex/b.ktx2': texture('orm', 'a'),
        }),
      ),
    ).toEqual([]);
  });

  it('name the first file of a group for every further copy', () => {
    expect(
      checkDuplicateAtlases(
        withTextures({
          'tex/a.ktx2': texture('normal', 'c'),
          'tex/b.ktx2': texture('normal', 'c'),
          'tex/c.ktx2': texture('normal', 'c'),
        }),
      ),
    ).toEqual([
      'tex/b.ktx2 duplicates tex/a.ktx2 (the same normal source image)',
      'tex/c.ktx2 duplicates tex/a.ktx2 (the same normal source image)',
    ]);
  });
});
