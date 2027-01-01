import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  KHR_DF_MODEL_RGBSDA,
  KHR_DF_TRANSFER_UNSPECIFIED,
  KHR_SUPERCOMPRESSION_ZLIB,
  KHR_SUPERCOMPRESSION_ZSTD,
  VK_FORMAT_R8G8B8A8_SRGB,
} from 'ktx-parse';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diskReader } from './files';
import { checkRuntimePack, inspectKtx2, resolveUri } from './format';
import {
  SLOT_KTX,
  type TestPack,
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
    const compressed = { buffer: 0, byteOffset: 0, byteLength: 64 };

    it('is allowed: it is never stored and only compressed views read it', async () => {
      const pack = await makePack(root);
      pack.json.buffers!.push(fallback);
      pack.json.bufferViews!.push({
        buffer: 1,
        byteLength: 64,
        extensions: { EXT_meshopt_compression: compressed },
      });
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
      pack.json.bufferViews![0].extensions = {
        EXT_meshopt_compression: { ...compressed, buffer: 1 },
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
        await writeFile(path.join(root, 'characters/test.bin'), new Uint8Array(size));
        expect((await check(pack)).findings).toEqual([]);
      },
    );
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
