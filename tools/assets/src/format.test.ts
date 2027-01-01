import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { VK_FORMAT_R8G8B8A8_SRGB } from 'ktx-parse';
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
    pack.json.bufferViews = [{ buffer: 0 }];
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
    pack.json.buffers = [{}];
    await savePack(pack);
    expect((await check(pack)).findings).toEqual([
      'characters/test.gltf: buffer 0 must be an external .bin next to the .gltf (uri: undefined)',
    ]);
  });

  describe('the meshopt fallback buffer', () => {
    const fallback = { extensions: { EXT_meshopt_compression: { fallback: true } } };

    it('is allowed: it is never stored and only compressed views read it', async () => {
      const pack = await makePack(root);
      pack.json.buffers!.push(fallback);
      pack.json.bufferViews!.push({
        buffer: 1,
        extensions: { EXT_meshopt_compression: { buffer: 0 } },
      });
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([]);
    });

    it('is not an excuse for a buffer that merely has no file', async () => {
      const pack = await makePack(root);
      pack.json.buffers!.push({ extensions: { EXT_meshopt_compression: { fallback: false } } });
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([
        'characters/test.gltf: buffer 1 must be an external .bin next to the .gltf (uri: undefined)',
      ]);
    });

    it('fails a view over it that is not compressed (its bytes do not exist)', async () => {
      const pack = await makePack(root);
      pack.json.buffers!.push(fallback);
      pack.json.bufferViews!.push({ buffer: 1 });
      await savePack(pack);
      expect((await check(pack)).findings).toEqual([
        'characters/test.gltf: buffer view 1 reads the meshopt fallback buffer but is not compressed',
      ]);
    });

    it('fails compressed data that is taken from it', async () => {
      const pack = await makePack(root);
      pack.json.buffers!.push(fallback);
      pack.json.bufferViews![0].extensions = { EXT_meshopt_compression: { buffer: 1 } };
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
    pack.json.buffers = [{ uri }];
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
});
