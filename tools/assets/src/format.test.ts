import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import {
  KHR_DF_MODEL_RGBSDA,
  KHR_DF_TRANSFER_UNSPECIFIED,
  KHR_SUPERCOMPRESSION_ZLIB,
  KHR_SUPERCOMPRESSION_ZSTD,
  VK_FORMAT_R8G8B8A8_SRGB,
} from 'ktx-parse';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diskReader } from './files';
import { checkRuntimePack, inspectKtx2, resolveUri } from './format';
import {
  SLOT_KTX,
  type TestPack,
  addCompressedView,
  makePack,
  savePack,
  syntheticKtx2,
  textureName,
} from './packTesting';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'sw-format-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const check = (pack: TestPack) => checkRuntimePack(pack.gltf, diskReader(pack.root));

/** Put a modified texture in place of one slot and point the pack at it. */
async function replaceTexture(pack: TestPack, index: number, bytes: Uint8Array) {
  const name = textureName(bytes);
  await writeFile(path.join(pack.root, name), bytes);
  pack.json.images![index].uri = `../${name}`;
  await savePack(pack);
  return name;
}

describe('G11 KTX2 files', () => {
  it('accepts ETC1S and UASTC files with a complete chain', () => {
    expect(inspectKtx2(syntheticKtx2({ model: 'etc1s' }))).toEqual({
      info: { width: 16, height: 16, levels: 5, model: 'etc1s', transfer: 'srgb' },
      findings: [],
    });
    expect(
      inspectKtx2(syntheticKtx2({ model: 'uastc', transfer: 'linear', width: 64 })),
    ).toMatchObject({
      info: { width: 64, height: 16, levels: 7, model: 'uastc', transfer: 'linear' },
      findings: [],
    });
  });

  it('accepts a non-square, non-power-of-two size with its complete chain (false-positive control)', () => {
    const result = inspectKtx2(syntheticKtx2({ width: 100, height: 20 }));
    expect(result.findings).toEqual([]);
    expect(result.info?.levels).toBe(7);
  });

  it('fails bytes that are not KTX2', () => {
    const { info, findings } = inspectKtx2(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    expect(info).toBeNull();
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('is not a valid KTX2 file');
  });

  it('fails an incomplete mip chain', () => {
    expect(inspectKtx2(syntheticKtx2({ levels: 3 })).findings).toEqual([
      'has 3 mip levels (header says 3), expected the complete chain of 5',
    ]);
  });

  it('fails sizes that are not a multiple of 4', () => {
    expect(inspectKtx2(syntheticKtx2({ width: 18, height: 16 })).findings).toEqual([
      'is 18x16; both sides must be a multiple of 4',
    ]);
  });

  it('fails an uncompressed pixel format', () => {
    const findings = inspectKtx2(syntheticKtx2({ vkFormat: VK_FORMAT_R8G8B8A8_SRGB })).findings;
    expect(findings).toEqual(['has a plain vkFormat (43); only Basis Universal is allowed']);
  });

  it('fails ETC1S data that is not BasisLZ supercompressed', () => {
    const file = syntheticKtx2({ model: 'etc1s', supercompression: KHR_SUPERCOMPRESSION_ZSTD });
    expect(inspectKtx2(file).findings).toEqual(['is ETC1S but not BasisLZ supercompressed']);
  });

  it('accepts UASTC with Zstandard supercompression and fails any other scheme', () => {
    const zstd = syntheticKtx2({ model: 'uastc', supercompression: KHR_SUPERCOMPRESSION_ZSTD });
    expect(inspectKtx2(zstd).findings).toEqual([]);
    const zlib = syntheticKtx2({ model: 'uastc', supercompression: KHR_SUPERCOMPRESSION_ZLIB });
    expect(inspectKtx2(zlib).findings).toEqual([
      'is UASTC with supercompression scheme 3, expected none or zstd',
    ]);
  });

  it('fails a colour model that is neither ETC1S nor UASTC', () => {
    const { info, findings } = inspectKtx2(syntheticKtx2({ colorModel: KHR_DF_MODEL_RGBSDA }));
    expect(findings).toEqual(['has colour model 1, expected ETC1S or UASTC']);
    expect(info).toBeNull();
  });

  it('fails a transfer function that is neither sRGB nor linear', () => {
    const file = syntheticKtx2({ transferFunction: KHR_DF_TRANSFER_UNSPECIFIED });
    const { info, findings } = inspectKtx2(file);
    expect(findings).toEqual(['has transfer function 0, expected sRGB or linear']);
    expect(info).toBeNull();
  });

  it('fails a height that is not a multiple of 4, and reports a size with both sides off once', () => {
    expect(inspectKtx2(syntheticKtx2({ width: 16, height: 18 })).findings).toEqual([
      'is 16x18; both sides must be a multiple of 4',
    ]);
    expect(inspectKtx2(syntheticKtx2({ width: 18, height: 18 })).findings).toEqual([
      'is 18x18; both sides must be a multiple of 4',
    ]);
  });

  it.each([
    ['a cube map', { faces: 6 }],
    ['an array of two layers', { layers: 2 }],
    ['an array of one layer', { layers: 1 }],
    ['a 3D texture', { depth: 4 }],
  ])('fails %s', (_name, options) => {
    expect(inspectKtx2(syntheticKtx2(options)).findings).toEqual([
      'must be a plain 2D texture (no cube, array or 3D data)',
    ]);
  });

  it('fails a header that asks the loader to generate the mip chain', () => {
    expect(inspectKtx2(syntheticKtx2({ levels: 1, headerLevels: 0 })).findings).toEqual([
      'has 1 mip levels (header says 0), expected the complete chain of 5',
    ]);
  });

  it.each([
    ['a height of zero (a 1D texture)', { width: 16, height: 0 }, 'is 16x0'],
    ['a width of zero', { width: 0, height: 16 }, 'is 0x16'],
    ['both sides zero', { width: 0, height: 0, levels: 1 }, 'is 0x0'],
  ])('fails %s, and does not judge a mip chain it cannot have', (_name, options, size) => {
    expect(inspectKtx2(syntheticKtx2(options)).findings).toEqual([
      `${size}; both sides must be above zero`,
    ]);
  });

  it.each([0, 2, 4])('fails a file whose mip level %i holds no data', (level) => {
    expect(inspectKtx2(syntheticKtx2({ emptyLevels: [level] })).findings).toEqual([
      `has no data in mip level ${level}`,
    ]);
  });

  describe('the data of a UASTC file', () => {
    const zstd = { model: 'uastc', supercompression: KHR_SUPERCOMPRESSION_ZSTD } as const;

    it('accepts every level at the size its mip needs, stored plain or in Zstandard frames (controls)', () => {
      expect(inspectKtx2(syntheticKtx2({ model: 'uastc' })).findings).toEqual([]);
      expect(inspectKtx2(syntheticKtx2(zstd)).findings).toEqual([]);
      expect(inspectKtx2(syntheticKtx2({ ...zstd, width: 100, height: 20 })).findings).toEqual([]);
    });

    it('fails a plain level that is not the size its mip needs', () => {
      expect(inspectKtx2(syntheticKtx2({ model: 'uastc', sizes: { 1: 48 } })).findings).toEqual([
        'has 48 bytes in mip level 1, but its 8x8 texels need 64 bytes of UASTC blocks',
      ]);
    });

    it('fails a plain level that stores more than its mip needs', () => {
      expect(inspectKtx2(syntheticKtx2({ model: 'uastc', sizes: { 1: 96 } })).findings).toEqual([
        'has 96 bytes in mip level 1, but its 8x8 texels need 64 bytes of UASTC blocks',
      ]);
    });

    it('fails a plain level whose header declares another uncompressed length than it stores', () => {
      const file = syntheticKtx2({ model: 'uastc', declared: { 2: 999 } });
      expect(inspectKtx2(file).findings).toEqual([
        'declares 999 uncompressed bytes for mip level 2 but stores 16',
      ]);
    });

    it('fails a plain level whose header declares fewer uncompressed bytes than it stores', () => {
      const file = syntheticKtx2({ model: 'uastc', declared: { 2: 8 } });
      expect(inspectKtx2(file).findings).toEqual([
        'declares 8 uncompressed bytes for mip level 2 but stores 16',
      ]);
    });

    it('fails a Zstandard level that declares the wrong size for its mip', () => {
      expect(inspectKtx2(syntheticKtx2({ ...zstd, sizes: { 1: 48 } })).findings).toEqual([
        'declares 48 bytes for mip level 1, but its 8x8 texels need 64 bytes of UASTC blocks',
      ]);
    });

    it('fails a Zstandard frame that decompresses to another length than the header declares', () => {
      const file = syntheticKtx2({ ...zstd, sizes: { 1: 48 }, declared: { 1: 64 } });
      expect(inspectKtx2(file).findings).toEqual([
        'mip level 1 decompresses to 48 bytes, not the 64 it declares',
      ]);
    });

    it('fails a Zstandard frame that would decompress to more than the header declares, and stops there', () => {
      const file = syntheticKtx2({ ...zstd, sizes: { 1: 50_000_000 }, declared: { 1: 64 } });
      expect(inspectKtx2(file).findings).toEqual([
        'mip level 1 decompresses to more than the 64 bytes it declares',
      ]);
    });

    it('fails a frame that holds a byte when the header declares none (the limit handed to the decompressor is never zero)', () => {
      const file = syntheticKtx2({ ...zstd, sizes: { 1: 1 }, declared: { 1: 0 } });
      expect(inspectKtx2(file).findings).toEqual([
        'declares 0 bytes for mip level 1, but its 8x8 texels need 64 bytes of UASTC blocks',
        'mip level 1 decompresses to 1 bytes, not the 0 it declares',
      ]);
    });

    it('judges a header that declares more bytes than a buffer can hold, and reports the frame, not the limit', () => {
      const declared = 2 ** 53;
      const file = syntheticKtx2({ ...zstd, declared: { 1: declared } });
      expect(inspectKtx2(file).findings).toEqual([
        `declares ${declared} bytes for mip level 1, but its 8x8 texels need 64 bytes of UASTC blocks`,
        `mip level 1 decompresses to 64 bytes, not the ${declared} it declares`,
      ]);
    });

    it('fails a damaged Zstandard frame, and only the level that is damaged', () => {
      const { findings } = inspectKtx2(syntheticKtx2({ ...zstd, damaged: [1] }));
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatch(/^mip level 1 is not a valid Zstandard frame \(.+\)$/);
    });

    it('judges every level and reports each one that is wrong', () => {
      const file = syntheticKtx2({ ...zstd, sizes: { 0: 240, 2: 32 } });
      expect(inspectKtx2(file).findings).toEqual([
        'declares 240 bytes for mip level 0, but its 16x16 texels need 256 bytes of UASTC blocks',
        'declares 32 bytes for mip level 2, but its 4x4 texels need 16 bytes of UASTC blocks',
      ]);
    });

    it('does not judge the size of a level that is empty: that level is reported once, as empty', () => {
      expect(inspectKtx2(syntheticKtx2({ model: 'uastc', emptyLevels: [1] })).findings).toEqual([
        'has no data in mip level 1',
      ]);
      expect(inspectKtx2(syntheticKtx2({ ...zstd, emptyLevels: [1] })).findings).toEqual([
        'has no data in mip level 1',
      ]);
    });

    it('leaves the data of an ETC1S file to the transcoder: its levels have no size a header could check', () => {
      expect(inspectKtx2(syntheticKtx2({ model: 'etc1s', sizes: { 1: 7 } })).findings).toEqual([]);
    });
  });
});

describe('G11 runtime packs', () => {
  it('passes a pack that meets the format', async () => {
    const pack = await makePack(root);
    const result = await check(pack);
    expect(result.findings).toEqual([]);
    expect(result.files).toHaveLength(6);
    expect(result.files).toContain('characters/test.bin');
    expect([...result.textures.keys()].sort()).toEqual(Object.values(pack.textures).sort());
  });

  it('fails a missing file', async () => {
    const pack = await makePack(root);
    expect((await checkRuntimePack('characters/none.gltf', diskReader(root))).findings).toEqual([
      'characters/none.gltf: file is missing',
    ]);
    await rm(path.join(root, pack.textures.normal));
    expect((await check(pack)).findings).toEqual([
      `characters/test.gltf: texture file ${pack.textures.normal} is missing`,
    ]);
  });

  it('fails a GLB or any file that is not glTF JSON', async () => {
    const pack = await makePack(root);
    await writeFile(
      path.join(root, pack.gltf),
      new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0]),
    );
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: is not glTF JSON (runtime packs are .gltf files, not .glb)',
    ]);
  });

  it('fails when a required extension is not declared', async () => {
    const pack = await makePack(root);
    pack.json.extensionsRequired = ['KHR_texture_basisu'];
    pack.json.extensionsUsed = ['EXT_meshopt_compression', 'STANSWORLD_tint_mask'];
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: EXT_meshopt_compression is not in extensionsRequired',
      'characters/test.gltf: KHR_texture_basisu is not in extensionsUsed',
    ]);
  });

  it('fails a pack that declares meshopt but compresses nothing', async () => {
    const pack = await makePack(root);
    pack.json.bufferViews = [{ buffer: 0, byteLength: 64 }];
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: declares EXT_meshopt_compression but no buffer view is compressed',
    ]);
  });

  it('fails an embedded image, a PNG and a WebP', async () => {
    const pack = await makePack(root);
    pack.json.images![0] = { bufferView: 0, mimeType: 'image/png' };
    pack.json.images![1].uri = '../tex/0123456789abcdef.png';
    pack.json.images![2].uri = '../tex/0123456789abcdef.webp';
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: image 0 is embedded; only external .ktx2 files are allowed',
      'characters/test.gltf: image 1 must be tex/<16 hex digits>.ktx2 (uri: ../tex/0123456789abcdef.png)',
      'characters/test.gltf: image 2 must be tex/<16 hex digits>.ktx2 (uri: ../tex/0123456789abcdef.webp)',
    ]);
  });

  it('fails a buffer without a file (a GLB-style embedded buffer)', async () => {
    const pack = await makePack(root);
    pack.json.buffers = [{ byteLength: 64 }];
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: buffer 0 must be an external .bin next to the .gltf (uri: undefined)',
    ]);
  });

  it('fails a buffer that is not a .bin file, even when the file exists', async () => {
    const pack = await makePack(root);
    await writeFile(path.join(root, 'characters/test.dat'), new Uint8Array(64));
    pack.json.buffers = [{ uri: 'test.dat', byteLength: 64 }];
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: buffer 0 must be an external .bin next to the .gltf (uri: test.dat)',
    ]);
  });

  it('fails a buffer file that is missing', async () => {
    const pack = await makePack(root);
    pack.json.buffers = [{ uri: 'missing.bin', byteLength: 64 }];
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: buffer file characters/missing.bin is missing',
    ]);
  });

  it('does not ask a pack without meshes for a compressed buffer view (false-positive control)', async () => {
    const pack = await makePack(root);
    pack.json.meshes = [];
    pack.json.accessors = [];
    pack.json.bufferViews = [];
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([]);
  });

  describe('the meshopt fallback buffer', () => {
    const fallback = {
      byteLength: 64,
      extensions: { EXT_meshopt_compression: { fallback: true } },
    };

    it('is allowed: it is never stored and only compressed views read it', async () => {
      const pack = await makePack(root);
      pack.json.buffers!.push(fallback);
      await addCompressedView(pack, { over: 1 });
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([]);
    });

    it('is not an excuse for a buffer that merely has no file', async () => {
      const pack = await makePack(root);
      pack.json.buffers!.push({
        byteLength: 64,
        extensions: { EXT_meshopt_compression: { fallback: false } },
      });
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([
        'characters/test.gltf: buffer 1 must be an external .bin next to the .gltf (uri: undefined)',
      ]);
    });

    it('is not a buffer that has a URI: that buffer is stored, so its file must exist', async () => {
      const pack = await makePack(root);
      pack.json.buffers = [{ uri: 'missing.bin', ...fallback }];
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([
        'characters/test.gltf: buffer file characters/missing.bin is missing',
      ]);
    });

    it('fails a view over it that is not compressed (its bytes do not exist)', async () => {
      const pack = await makePack(root);
      pack.json.buffers!.push(fallback);
      pack.json.bufferViews!.push({ buffer: 1, byteLength: 64 });
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([
        'characters/test.gltf: buffer view 1 reads the meshopt fallback buffer but is not compressed',
      ]);
    });

    it('fails compressed data that is taken from it', async () => {
      const pack = await makePack(root);
      pack.json.buffers!.push(fallback);
      const view = pack.json.bufferViews![0];
      view.extensions = {
        EXT_meshopt_compression: {
          ...(view.extensions!.EXT_meshopt_compression as Record<string, unknown>),
          buffer: 1,
        },
      };
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([
        'characters/test.gltf: buffer view 0 takes its compressed data from the fallback buffer, which is not stored',
      ]);
    });
  });

  it.each([
    ['a data URI', 'data:application/octet-stream;base64,AAAA'],
    ['a URL', 'https://example.com/a.bin'],
    ['an absolute path', '/etc/passwd'],
    ['a path that leaves the folder', '../other/test.bin'],
    ['a percent-encoded path', 'te%73t.bin'],
    ['a backslash path', '..\\test.bin'],
  ])('fails a buffer URI that is %s', async (_name, uri) => {
    const pack = await makePack(root);
    pack.json.buffers = [{ uri, byteLength: 64 }];
    await savePack(pack);
    const { findings } = await check(pack);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain('must be an external .bin next to the .gltf');
  });

  it('fails a texture that has a fallback source', async () => {
    const pack = await makePack(root);
    pack.json.textures![1].source = 1;
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: texture 1 has a fallback image; only KHR_texture_basisu images are allowed',
    ]);
  });

  it('fails a texture that has no KHR_texture_basisu image', async () => {
    const pack = await makePack(root);
    pack.json.textures!.push({});
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: texture 4 has no KHR_texture_basisu image',
    ]);
  });

  it('fails an image that does not declare the KTX2 mime type', async () => {
    const pack = await makePack(root);
    pack.json.images![0].mimeType = 'image/png';
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: image 0 has mime type image/png, expected image/ktx2',
    ]);
  });

  it('judges an emissive texture as a colour texture', async () => {
    const pack = await makePack(root);
    pack.json.materials![0].emissiveTexture = { index: 0 };
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([]);

    pack.json.materials![0].emissiveTexture = { index: 1 };
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      `characters/test.gltf: ${pack.textures.normal} is used both as a colour texture and as a data texture`,
    ]);
  });

  it('fails a texture file that was renamed away from its content hash', async () => {
    const pack = await makePack(root);
    const wrong = 'tex/ffffffffffffffff.ktx2';
    await rename(path.join(root, pack.textures.orm), path.join(root, wrong));
    pack.json.images![2].uri = `../${wrong}`;
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      `characters/test.gltf: ${wrong} does not match its content hash`,
    ]);
  });

  it('fails a texture file whose name differs from its content hash in the last digit only', async () => {
    const pack = await makePack(root);
    const stem = path.posix.basename(pack.textures.orm, '.ktx2');
    const wrong = `tex/${stem.slice(0, -1)}${stem.endsWith('0') ? '1' : '0'}.ktx2`;
    await rename(path.join(root, pack.textures.orm), path.join(root, wrong));
    pack.json.images![2].uri = `../${wrong}`;
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      `characters/test.gltf: ${wrong} does not match its content hash`,
    ]);
  });

  it('fails an image or a texture that nothing uses', async () => {
    const pack = await makePack(root);
    pack.json.images!.push({ ...pack.json.images![0] });
    pack.json.textures!.push({ extensions: { KHR_texture_basisu: { source: 0 } } });
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: texture 4 is not used by any material',
      'characters/test.gltf: image 4 is not used by any texture',
    ]);
  });

  it('fails a broken texture and names the file', async () => {
    const pack = await makePack(root);
    const name = await replaceTexture(pack, 1, syntheticKtx2({ ...SLOT_KTX.normal, levels: 2 }));
    expect((await check(pack)).findings).toEqual([
      `characters/test.gltf: ${name} has 2 mip levels (header says 2), expected the complete chain of 5`,
    ]);
  });

  it('fails a colour texture stored linear and a data texture stored sRGB', async () => {
    const pack = await makePack(root);
    const colour = await replaceTexture(
      pack,
      0,
      syntheticKtx2({ ...SLOT_KTX.baseColor, transfer: 'linear' }),
    );
    const data = await replaceTexture(
      pack,
      1,
      syntheticKtx2({ ...SLOT_KTX.normal, transfer: 'srgb' }),
    );
    expect((await check(pack)).findings).toEqual([
      `characters/test.gltf: ${colour} is stored as linear but used as srgb`,
      `characters/test.gltf: ${data} is stored as srgb but used as linear`,
    ]);
  });

  it('fails one image that a colour slot and a data slot share', async () => {
    const pack = await makePack(root);
    pack.json.materials![0].normalTexture = { index: 0 };
    await savePack(pack);
    const { findings } = await check(pack);
    expect(findings).toContain(
      `characters/test.gltf: ${pack.textures.baseColor} is used both as a colour texture and as a data texture`,
    );
  });

  describe('a file that two image entries name', () => {
    it('keeps every use of it, not the last one (the normal map reads the ORM file)', async () => {
      const pack = await makePack(root);
      pack.json.images![1].uri = pack.json.images![2].uri;
      await savePack(pack);
      const result = await check(pack);
      expect(result.findings).toEqual([]);
      expect(result.uses.get(pack.textures.orm)).toEqual(new Set(['normal', 'orm']));
      expect(result.files).not.toContain(pack.textures.normal);
    });

    it('fails it as both a colour and a data texture, whichever entry comes last', async () => {
      const pack = await makePack(root);
      pack.json.images![1].uri = pack.json.images![0].uri;
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([
        `characters/test.gltf: ${pack.textures.baseColor} is used both as a colour texture and as a data texture`,
      ]);
    });

    it('inspects it once: a broken file is reported once, not once per entry', async () => {
      const pack = await makePack(root);
      const name = await replaceTexture(pack, 1, syntheticKtx2({ ...SLOT_KTX.normal, levels: 2 }));
      pack.json.images![2].uri = `../${name}`;
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([
        `characters/test.gltf: ${name} has 2 mip levels (header says 2), expected the complete chain of 5`,
      ]);
    });
  });

  it('fails an image that has both a uri and a buffer view: it is embedded', async () => {
    const pack = await makePack(root);
    pack.json.images![0] = { ...pack.json.images![0], bufferView: 0 };
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: image 0 is embedded; only external .ktx2 files are allowed',
    ]);
  });

  it('fails a fallback source at index zero, which is an image like any other', async () => {
    const pack = await makePack(root);
    pack.json.textures![1].source = 0;
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: texture 1 has a fallback image; only KHR_texture_basisu images are allowed',
    ]);
  });

  describe('a file that does not have the shape of glTF', () => {
    it('is reported with what is wrong, and nothing else is judged of it', async () => {
      const pack = await makePack(root);
      pack.json.bufferViews![0].buffer = 7;
      await savePack(pack);
      const result = await check(pack);
      expect(result.findings).toEqual([
        'characters/test.gltf: buffer view 0: buffer 7 does not exist',
      ]);
      expect(result.json).toBeNull();
      expect(result.files).toEqual(['characters/test.gltf']);
    });

    it.each([
      ['null', 'null'],
      ['an array', '[]'],
      ['a number', '5'],
    ])('fails a root that is %s instead of crashing', async (_name, text) => {
      const pack = await makePack(root);
      await writeFile(path.join(root, pack.gltf), text);
      const result = await check(pack);
      expect(result.findings).toEqual([
        'characters/test.gltf: is not glTF JSON (runtime packs are .gltf files, not .glb)',
      ]);
      expect(result.json).toBeNull();
    });

    it('fails a file without an asset version', async () => {
      const pack = await makePack(root);
      delete pack.json.asset;
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([
        'characters/test.gltf: asset.version must be "2.0"',
      ]);
    });

    it('fails a texture over an image that does not exist', async () => {
      const pack = await makePack(root);
      pack.json.textures![0].extensions = { KHR_texture_basisu: { source: 9 } };
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([
        'characters/test.gltf: texture 0: image 9 does not exist',
      ]);
    });

    it.each([
      ['a URI that is a number', 'buffers', 0, 7],
      [
        'an extension list that is not a list',
        'extensionsUsed',
        undefined,
        'EXT_meshopt_compression',
      ],
    ])('fails %s instead of crashing on it', async (_name, key, index, value) => {
      const pack = await makePack(root);
      const table = pack.json as unknown as Record<string, unknown>;
      if (index === undefined) table[key] = value;
      else (table[key] as Record<string, unknown>[])[index].uri = value;
      await savePack(pack);
      const { findings } = await check(pack);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatch(/must be (text|a list of names)/);
    });
  });

  describe('a file that its loader cannot read', () => {
    it("is reported with the loader's reason, and nothing else is judged of it", async () => {
      const pack = await makePack(root);
      Object.assign(pack.json, { cameras: [{}] });
      await savePack(pack);
      const result = await check(pack);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]).toMatch(
        /^characters\/test\.gltf: the glTF loader cannot read this pack \(.+\)$/,
      );
      expect(result.json).toBeNull();
    });

    it('is a finding even when the loader gives no message', async () => {
      const pack = await makePack(root);
      const readJSON = vi.spyOn(NodeIO.prototype, 'readJSON').mockRejectedValueOnce(new Error(''));
      try {
        const result = await check(pack);
        expect(result.findings).toEqual([
          'characters/test.gltf: the glTF loader cannot read this pack ()',
        ]);
        expect(result.json).toBeNull();
      } finally {
        readJSON.mockRestore();
      }
    });

    it('is not asked about a pack that already has findings: they are reported alone', async () => {
      const pack = await makePack(root);
      Object.assign(pack.json, { cameras: [{}] });
      await savePack(pack);
      await rm(path.join(root, pack.textures.normal));
      expect((await check(pack)).findings).toEqual([
        `characters/test.gltf: texture file ${pack.textures.normal} is missing`,
      ]);
    });

    it('reads a pack with cameras and a declared material extension (false-positive control)', async () => {
      const pack = await makePack(root);
      Object.assign(pack.json, {
        cameras: [{ type: 'perspective', perspective: { yfov: 0.8, znear: 0.1 } }],
        extensionsUsed: [...pack.json.extensionsUsed!, 'KHR_materials_clearcoat'],
      });
      Object.assign(pack.json.materials![0].extensions!, {
        KHR_materials_clearcoat: { clearcoatFactor: 0.5, clearcoatTexture: { index: 0 } },
      });
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([]);
    });

    it('is given the files under the names the glTF gives them, not under their paths', async () => {
      const pack = await makePack(root);
      pack.json.buffers![0].uri = './test.bin';
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([]);
    });

    it('is given a copy: the JSON that later gates read is the file as it was written', async () => {
      const pack = await makePack(root);
      const result = await check(pack);
      expect(result.findings).toEqual([]);
      expect(result.json).toEqual(JSON.parse(await readFile(path.join(root, pack.gltf), 'utf8')));
    });

    it('is given every buffer file of the pack, not only the first (control: a view whose data is in the second)', async () => {
      const pack = await makePack(root);
      await MeshoptEncoder.ready;
      const [count, stride] = [4, 16];
      const data = MeshoptEncoder.encodeGltfBuffer(
        new Uint8Array(count * stride),
        count,
        stride,
        'ATTRIBUTES',
      );
      await writeFile(path.join(root, 'characters/second.bin'), data);
      pack.json.buffers!.push({ uri: 'second.bin', byteLength: data.length });
      pack.json.bufferViews!.push({
        buffer: 0,
        byteOffset: 0,
        byteLength: count * stride,
        byteStride: stride,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 1,
            byteOffset: 0,
            byteLength: data.length,
            byteStride: stride,
            count,
            mode: 'ATTRIBUTES',
            filter: 'NONE',
          },
        },
      });
      await savePack(pack);
      const result = await check(pack);
      expect(result.findings).toEqual([]);
      expect(result.json).not.toBeNull();
    });

    it('prints nothing for an optional extension it does not know (the logger is silent)', async () => {
      const pack = await makePack(root);
      pack.json.extensionsUsed = [...pack.json.extensionsUsed!, 'VENDOR_not_known_optional'];
      await savePack(pack);
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation(() => undefined),
      );
      try {
        expect((await check(pack)).findings).toEqual([]);
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });

  describe('a buffer file against the length its glTF declares', () => {
    it.each([
      [1, 'has 1 bytes'],
      [63, 'has 63 bytes'],
    ])('fails a file of %i bytes when the buffer declares 64', async (size, has) => {
      const pack = await makePack(root);
      await writeFile(path.join(root, 'characters/test.bin'), new Uint8Array(size));
      expect((await check(pack)).findings).toEqual([
        `characters/test.gltf: buffer file characters/test.bin ${has}, but buffer 0 declares 64`,
      ]);
    });

    it.each([64, 65, 4096])(
      'accepts a file of %i bytes (as long as declared, or longer)',
      async (size) => {
        const pack = await makePack(root);
        const stored = new Uint8Array(await readFile(path.join(root, 'characters/test.bin')));
        const longer = new Uint8Array(size);
        longer.set(stored.subarray(0, size));
        await writeFile(path.join(root, 'characters/test.bin'), longer);
        expect((await check(pack)).findings).toEqual([]);
      },
    );

    it('reports only its length when the file is too short, even when its bytes are also damaged', async () => {
      const pack = await makePack(root);
      const file = path.join(root, 'characters/test.bin');
      const stored = new Uint8Array(await readFile(file));
      const shorter = stored.slice(0, 63);
      shorter[0] = 0;
      await writeFile(file, shorter);
      expect((await check(pack)).findings).toEqual([
        'characters/test.gltf: buffer file characters/test.bin has 63 bytes, but buffer 0 declares 64',
      ]);
    });
  });

  describe('the compressed data of a buffer view', () => {
    const bin = 'characters/test.bin';
    const extensionOf = (pack: TestPack, view = 0) =>
      pack.json.bufferViews![view].extensions!.EXT_meshopt_compression as {
        byteOffset?: number;
        byteLength: number;
        byteStride: number;
        count: number;
        mode: string;
      };
    async function damage(pack: TestPack, at: number) {
      const bytes = new Uint8Array(await readFile(path.join(pack.root, bin)));
      bytes[at] = 0;
      await writeFile(path.join(pack.root, bin), bytes);
    }
    const failing = (view: number) =>
      new RegExp(
        `^characters/test\\.gltf: buffer view ${view}: the compressed data does not decode \\(.+\\)$`,
      );

    it('decodes what is stored, in every mode (controls)', async () => {
      const pack = await makePack(root);
      await addCompressedView(pack, { count: 4, stride: 16 });
      await addCompressedView(pack, { mode: 'TRIANGLES', count: 6, stride: 2 });
      await addCompressedView(pack, { mode: 'TRIANGLES', count: 3, stride: 4 });
      await addCompressedView(pack, { mode: 'INDICES', count: 5, stride: 4 });
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([]);
    });

    it('waits for the decoder to be ready before it decodes anything', async () => {
      const pack = await makePack(root);
      const ready = MeshoptDecoder.ready;
      const decodeGltfBuffer = MeshoptDecoder.decodeGltfBuffer;
      let released = false;
      const readyLater = ready.then(
        () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              released = true;
              resolve();
            }, 20),
          ),
      );
      const readyWhenDecoding: boolean[] = [];
      const decode = vi.spyOn(MeshoptDecoder, 'decodeGltfBuffer').mockImplementation((...args) => {
        readyWhenDecoding.push(released);
        return decodeGltfBuffer.apply(MeshoptDecoder, args);
      });
      (MeshoptDecoder as { ready: Promise<void> }).ready = readyLater;
      try {
        expect((await check(pack)).findings).toEqual([]);
      } finally {
        (MeshoptDecoder as { ready: Promise<void> }).ready = ready;
        decode.mockRestore();
      }
      // The gate decodes the one compressed view, and the loader stage decodes it again: both after the wait.
      expect(readyWhenDecoding).toEqual([true, true]);
    });

    it('fails data whose first byte is damaged', async () => {
      const pack = await makePack(root);
      await damage(pack, extensionOf(pack).byteOffset ?? 0);
      const { findings } = await check(pack);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatch(failing(0));
    });

    it('fails data that is cut short', async () => {
      const pack = await makePack(root);
      extensionOf(pack).byteLength = 5;
      await savePack(pack);
      const { findings } = await check(pack);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatch(failing(0));
    });

    it('fails a count that the data cannot fill', async () => {
      const pack = await makePack(root);
      const view = pack.json.bufferViews![0];
      extensionOf(pack).count = 400;
      view.byteLength = 400 * extensionOf(pack).byteStride;
      pack.json.buffers![0].byteLength = view.byteLength;
      const stored = new Uint8Array(await readFile(path.join(root, bin)));
      const longer = new Uint8Array(view.byteLength);
      longer.set(stored);
      await writeFile(path.join(root, bin), longer);
      await savePack(pack);
      const { findings } = await check(pack);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatch(failing(0));
    });

    it.each<[string, { mode: 'ATTRIBUTES' | 'INDICES'; count: number; stride: number }, string]>([
      ['attributes', { mode: 'ATTRIBUTES', count: 6, stride: 4 }, 'TRIANGLES'],
      ['an index sequence', { mode: 'INDICES', count: 5, stride: 4 }, 'ATTRIBUTES'],
    ])(
      'fails %s declared in another mode than they were written in',
      async (_name, written, declared) => {
        const pack = await makePack(root);
        const view = await addCompressedView(pack, written);
        extensionOf(pack, view).mode = declared;
        pack.json.bufferViews![view].byteStride = written.stride;
        await savePack(pack);
        const { findings } = await check(pack);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatch(failing(view));
      },
    );

    it('reports every view that does not decode, each by its number', async () => {
      const pack = await makePack(root);
      const second = await addCompressedView(pack);
      await savePack(pack);
      await damage(pack, extensionOf(pack).byteOffset ?? 0);
      await damage(pack, extensionOf(pack, second).byteOffset ?? 0);
      const { findings } = await check(pack);
      expect(findings).toHaveLength(2);
      expect(findings[0]).toMatch(failing(0));
      expect(findings[1]).toMatch(failing(second));
    });
  });
});

describe('resolveUri', () => {
  it('resolves against the folder of the .gltf', () => {
    expect(resolveUri('characters/a.gltf', '../tex/x.ktx2')).toBe('tex/x.ktx2');
    expect(resolveUri('a.gltf', 'tex/x.ktx2')).toBe('tex/x.ktx2');
    expect(resolveUri('characters/a.gltf', 'a.bin')).toBe('characters/a.bin');
  });

  it('refuses a path that leaves the asset root', () => {
    expect(resolveUri('a.gltf', '../x.ktx2')).toBeNull();
    expect(resolveUri('characters/a.gltf', '../../x.ktx2')).toBeNull();
    expect(resolveUri('a.gltf', '..')).toBeNull();
  });

  it('refuses a query and a fragment', () => {
    expect(resolveUri('a.gltf', 'a.bin?version=2')).toBeNull();
    expect(resolveUri('a.gltf', 'a.bin#part')).toBeNull();
  });
});
