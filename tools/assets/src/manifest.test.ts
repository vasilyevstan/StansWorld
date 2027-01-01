import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diskReader } from './files';
import { checkRuntimePack } from './format';
import {
  type BuildRecord,
  MANIFEST_NAME,
  type Manifest,
  ManifestError,
  describePack,
  emptyManifest,
  mergePack,
  parseManifest,
  serialiseManifest,
  verifyFiles,
} from './manifest';
import { sha256Hex } from './maps';
import { type TestPack, commitPack, makeCheckablePack, testRecord } from './packTesting';
import { makePipe, runWatched } from './pipeTesting';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'sw-manifest-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const describeOnDisk = async (pack: TestPack, record: BuildRecord) =>
  describePack(root, pack.gltf, await checkRuntimePack(pack.gltf, diskReader(root)), record);

async function committed(): Promise<{ pack: TestPack; manifest: Manifest }> {
  const pack = await makeCheckablePack(root);
  return { pack, manifest: await commitPack(pack, testRecord(pack)) };
}

const loadManifest = async () =>
  parseManifest(await readFile(path.join(root, MANIFEST_NAME), 'utf8'));

describe('manifest text', () => {
  it('reads back exactly what it wrote', async () => {
    const { manifest } = await committed();
    expect(parseManifest(serialiseManifest(manifest))).toEqual(manifest);
    expect(parseManifest(serialiseManifest(emptyManifest()))).toEqual(emptyManifest());
  });

  it('writes the same bytes whatever order the keys were added in, at every depth', async () => {
    const { manifest } = await committed();
    const reverseKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reverseKeys);
      if (typeof value !== 'object' || value === null) return value;
      return Object.fromEntries(
        Object.entries(value)
          .reverse()
          .map(([key, inner]) => [key, reverseKeys(inner)]),
      );
    };
    const text = serialiseManifest(manifest);
    expect(serialiseManifest(reverseKeys(manifest) as Manifest)).toBe(text);
    expect(text.endsWith('}\n')).toBe(true);
    expect(Object.keys(JSON.parse(text))).toEqual(['files', 'packs', 'textures', 'version']);
  });

  it('has a fixed layout: two-space indent, sorted keys, a final newline', () => {
    expect(serialiseManifest(emptyManifest())).toBe(
      '{\n  "files": {},\n  "packs": {},\n  "textures": {},\n  "version": 1\n}\n',
    );
  });

  it('keeps the order of a pack file list, which sorting keys must not touch', async () => {
    const { manifest, pack } = await committed();
    const files = manifest.packs[pack.gltf].files;
    expect(files).toEqual([...files].sort());
    expect(parseManifest(serialiseManifest(manifest)).packs[pack.gltf].files).toEqual(files);
  });
});

type Table = Record<string, Record<string, unknown>>;
interface Raw {
  [key: string]: unknown;
  version: unknown;
  files: Table;
  textures: Table;
  packs: Table;
}
const first = (table: Table) => Object.values(table)[0];
const firstKey = (table: Table) => Object.keys(table)[0];
const density = (raw: Raw) => (first(raw.packs).density as Record<string, unknown>[])[0];

describe('parseManifest', () => {
  it.each<[string, string, RegExp]>([
    ['text that is not JSON', '{', /manifest\.json is not valid JSON/],
    ['an array', '[]', /manifest\.json must be an object/],
    ['null', 'null', /manifest\.json must be an object/],
  ])('rejects %s', (_name, text, expected) => {
    expect(() => parseManifest(text)).toThrow(ManifestError);
    expect(() => parseManifest(text)).toThrow(expected);
  });

  it.each<[string, (raw: Raw) => void, RegExp]>([
    ['another version', (raw) => void (raw.version = 2), /version must be 1/],
    ['an unknown top-level key', (raw) => void (raw.extra = 1), /has an unknown key "extra"/],
    [
      'files that are not an object',
      (raw) => void (raw.files = [] as never),
      /files must be an object/,
    ],
    [
      'a file entry with an unknown key',
      (raw) => void (first(raw.files).extra = 1),
      /has an unknown key "extra"/,
    ],
    [
      'a negative size',
      (raw) => void (first(raw.files).bytes = -1),
      /\.bytes must be a non-negative integer/,
    ],
    [
      'a fractional size',
      (raw) => void (first(raw.files).bytes = 1.5),
      /\.bytes must be a non-negative integer/,
    ],
    [
      'a size in text',
      (raw) => void (first(raw.files).bytes = '1'),
      /\.bytes must be a non-negative integer/,
    ],
    [
      'an upper-case hash',
      (raw) => void (first(raw.files).sha256 = 'A'.repeat(64)),
      /\.sha256 must be a SHA-256 in lower-case hex/,
    ],
    [
      'a short hash',
      (raw) => void (first(raw.files).sha256 = 'a'.repeat(63)),
      /\.sha256 must be a SHA-256/,
    ],
    [
      'a hash that is not text',
      (raw) => void (first(raw.files).sha256 = 7),
      /\.sha256 must be a SHA-256/,
    ],
    [
      'an unknown texture slot',
      (raw) => void (first(raw.textures).slot = 'diffuse'),
      /\.slot must be one of baseColor, normal, orm, tintMask/,
    ],
    [
      'an unknown texture model',
      (raw) => void (first(raw.textures).model = 'bc7'),
      /\.model must be etc1s or uastc/,
    ],
    [
      'a negative texture width',
      (raw) => void (first(raw.textures).width = -4),
      /\.width must be a non-negative integer/,
    ],
    [
      'a level count in text',
      (raw) => void (first(raw.textures).levels = '5'),
      /\.levels must be a non-negative integer/,
    ],
    [
      'a bad source hash',
      (raw) => void (first(raw.textures).sourceSha256 = 'xyz'),
      /\.sourceSha256 must be a SHA-256/,
    ],
    [
      'std with two numbers',
      (raw) => void (first(raw.textures).std = [1, 2]),
      /\.std must be three numbers/,
    ],
    [
      'std with a text entry',
      (raw) => void (first(raw.textures).std = [1, 2, '3']),
      /\.std must be a number/,
    ],
    [
      'coverage that is not a list',
      (raw) => void (first(raw.textures).coverage = 1),
      /\.coverage must be three numbers/,
    ],
    [
      'coverage that is a three-letter string',
      (raw) => void (first(raw.textures).coverage = 'abc'),
      /\.coverage must be three numbers/,
    ],
    [
      'a pack with an unknown key',
      (raw) => void (first(raw.packs).extra = 1),
      /has an unknown key "extra"/,
    ],
    [
      'a pack without a file list',
      (raw) => void delete first(raw.packs).files,
      /must list files and density/,
    ],
    [
      'a pack without a density list',
      (raw) => void delete first(raw.packs).density,
      /must list files and density/,
    ],
    [
      'a pack with an empty target',
      (raw) => void (first(raw.packs).target = ''),
      /\.target must be a non-empty string/,
    ],
    [
      'a density band that does not exist',
      (raw) => void (density(raw).band = 'lod9'),
      /\.band must be a LOD band or null/,
    ],
    [
      'a density without a material',
      (raw) => void (density(raw).material = ''),
      /\.material must be a non-empty string/,
    ],
    [
      'a density in text',
      (raw) => void (density(raw).pxPerMetre = '60'),
      /\.pxPerMetre must be a number/,
    ],
    [
      'a negative triangle count',
      (raw) => void (density(raw).triangles = -1),
      /\.triangles must be a non-negative integer/,
    ],
  ])('rejects %s', async (_name, damage, expected) => {
    const { manifest } = await committed();
    const raw = JSON.parse(serialiseManifest(manifest)) as Raw;
    damage(raw);
    const text = JSON.stringify(raw);
    expect(() => parseManifest(text)).toThrow(ManifestError);
    expect(() => parseManifest(text)).toThrow(expected);
  });

  it('accepts a density entry that belongs to no LOD band', async () => {
    const { manifest } = await committed();
    const raw = JSON.parse(serialiseManifest(manifest)) as Raw;
    density(raw).band = null;
    expect(
      parseManifest(JSON.stringify(raw)).packs['characters/test.gltf'].density[0].band,
    ).toBeNull();
  });

  it.each(['lodH', 'lod0', 'lod1', 'lod2'])('accepts %s as a density band', async (band) => {
    const { manifest } = await committed();
    const raw = JSON.parse(serialiseManifest(manifest)) as Raw;
    density(raw).band = band;
    const parsed = parseManifest(JSON.stringify(raw));
    expect(parsed.packs['characters/test.gltf'].density[0].band).toBe(band);
  });

  it('rejects a number that overflows to infinity', async () => {
    const { manifest } = await committed();
    const text = serialiseManifest(manifest).replace('"pxPerMetre": 60', '"pxPerMetre": 1e999');
    expect(text).toContain('1e999');
    expect(() => parseManifest(text)).toThrow(/\.pxPerMetre must be a number/);
  });

  const badPaths = [
    '/abs/file.bin',
    '../up.bin',
    './here.bin',
    'a//b.bin',
    'a\\b.bin',
    'a/./b.bin',
    'a/../b.bin',
    '',
  ];
  describe.each(['files', 'textures', 'packs'] as const)('a path in %s', (section) => {
    it.each(badPaths)('rejects "%s" as a key', async (bad) => {
      const { manifest } = await committed();
      const raw = JSON.parse(serialiseManifest(manifest)) as Raw;
      raw[section][bad] = raw[section][firstKey(raw[section])];
      expect(() => parseManifest(JSON.stringify(raw))).toThrow(
        new RegExp(`${section} "${bad.replace(/[\\/.]/g, '\\$&')}" is not a plain relative path`),
      );
    });
  });

  it.each(badPaths.filter((bad) => bad !== ''))('rejects "%s" in a pack file list', async (bad) => {
    const { manifest } = await committed();
    const raw = JSON.parse(serialiseManifest(manifest)) as Raw;
    (first(raw.packs).files as string[]).push(bad);
    expect(() => parseManifest(JSON.stringify(raw))).toThrow(/is not a plain relative path/);
  });

  it('accepts nested relative paths with dots inside a name', async () => {
    const { manifest } = await committed();
    const raw = JSON.parse(serialiseManifest(manifest)) as Raw;
    raw.files['characters/a.b/c.d.bin'] = first(raw.files);
    expect(Object.keys(parseManifest(JSON.stringify(raw)).files)).toContain(
      'characters/a.b/c.d.bin',
    );
  });
});

describe('describePack', () => {
  it('hashes every file of the pack and combines them with the build record', async () => {
    const pack = await makeCheckablePack(root, undefined, { normal: { width: 32, height: 8 } });
    const record = testRecord(pack);
    const result = await describeOnDisk(pack, record);

    expect(result.key).toBe('characters/test.gltf');
    expect(Object.keys(result.files)).toEqual(
      [pack.gltf, 'characters/test.bin', ...Object.values(pack.textures)].sort(),
    );
    for (const [file, entry] of Object.entries(result.files)) {
      const bytes = await readFile(path.join(root, file));
      expect(entry).toEqual({ bytes: bytes.length, sha256: sha256Hex(bytes) });
    }
    expect(result.entry.files).toEqual(Object.keys(result.files));
    expect(result.entry.target).toBe('tiny');
    expect(result.entry.density).toEqual(record.density);

    const texture = result.textures[pack.textures.normal];
    expect(texture).toMatchObject({
      slot: 'normal',
      width: 32,
      height: 8,
      levels: 6,
      model: 'uastc',
      sourceSha256: record.textures[pack.textures.normal].sourceSha256,
      std: [40, 40, 40],
      coverage: [1, 1, 1],
      sha256: result.files[pack.textures.normal].sha256,
      bytes: result.files[pack.textures.normal].bytes,
    });
    expect(result.textures[pack.textures.baseColor].model).toBe('etc1s');
    expect(Object.keys(result.textures).sort()).toEqual(Object.values(pack.textures).sort());
  });

  it('gives the manifest its own copy of the density list', async () => {
    const pack = await makeCheckablePack(root);
    const record = testRecord(pack);
    const result = await describeOnDisk(pack, record);
    result.entry.density.pop();
    expect(record.density).toHaveLength(1);
  });

  it('fails when a file of the pack has vanished since it was checked', async () => {
    const pack = await makeCheckablePack(root);
    const checked = await checkRuntimePack(pack.gltf, diskReader(root));
    await rm(path.join(root, 'characters/test.bin'));
    await expect(describePack(root, pack.gltf, checked, testRecord(pack))).rejects.toThrow(
      'cannot describe characters/test.bin: the file is missing',
    );
  });

  it('fails when the build record knows nothing about a texture', async () => {
    const pack = await makeCheckablePack(root);
    const record = testRecord(pack);
    delete record.textures[pack.textures.orm];
    await expect(describeOnDisk(pack, record)).rejects.toThrow(
      `the build record has nothing for texture ${pack.textures.orm}`,
    );
  });
});

describe('mergePack', () => {
  it('adds a pack to an empty manifest', async () => {
    const pack = await makeCheckablePack(root);
    const result = await describeOnDisk(pack, testRecord(pack));
    const { manifest, obsolete } = mergePack(emptyManifest(), result);
    expect(obsolete).toEqual([]);
    expect(manifest).toEqual({
      version: 1,
      files: result.files,
      textures: result.textures,
      packs: { [pack.gltf]: result.entry },
    });
  });

  it('lists a shared atlas once when a second pack uses it', async () => {
    const a = await makeCheckablePack(root);
    const b = await makeCheckablePack(root, 'characters/b.gltf');
    const base = mergePack(emptyManifest(), await describeOnDisk(a, testRecord(a))).manifest;
    const { manifest, obsolete } = mergePack(base, await describeOnDisk(b, testRecord(b)));
    expect(obsolete).toEqual([]);
    expect(Object.keys(manifest.packs).sort()).toEqual([
      'characters/b.gltf',
      'characters/test.gltf',
    ]);
    expect(Object.keys(manifest.textures)).toHaveLength(4);
    expect(Object.keys(manifest.files)).toHaveLength(8);
    expect(await verifyFiles(root, manifest)).toEqual([]);
  });

  it('drops the files only the old version of a replaced pack used, and reports them', async () => {
    const old = await makeCheckablePack(root);
    const base = mergePack(emptyManifest(), await describeOnDisk(old, testRecord(old))).manifest;
    const next = await makeCheckablePack(root, old.gltf, { baseColor: { salt: 77 } });
    const { manifest, obsolete } = mergePack(base, await describeOnDisk(next, testRecord(next)));
    expect(obsolete).toEqual([old.textures.baseColor]);
    expect(manifest.files).not.toHaveProperty([old.textures.baseColor]);
    expect(manifest.textures).not.toHaveProperty([old.textures.baseColor]);
    expect(manifest.files).toHaveProperty([next.textures.baseColor]);
    expect(Object.keys(manifest.textures)).toHaveLength(4);
    // The build deletes what mergePack reports as obsolete; the hash chain must then hold, which
    // also shows that the replaced pack's own files carry their new entries.
    for (const file of obsolete) await rm(path.join(root, file));
    expect(await verifyFiles(root, manifest)).toEqual([]);
  });

  it('keeps a file that another pack still uses when one pack is replaced', async () => {
    const a = await makeCheckablePack(root);
    const b = await makeCheckablePack(root, 'characters/b.gltf');
    let manifest = mergePack(emptyManifest(), await describeOnDisk(a, testRecord(a))).manifest;
    manifest = mergePack(manifest, await describeOnDisk(b, testRecord(b))).manifest;
    const b2 = await makeCheckablePack(root, b.gltf, { baseColor: { salt: 55 } });
    const merged = mergePack(manifest, await describeOnDisk(b2, testRecord(b2)));
    expect(merged.obsolete).toEqual([]);
    expect(merged.manifest.files).toHaveProperty([a.textures.baseColor]);
    expect(merged.manifest.files).toHaveProperty([b2.textures.baseColor]);
    expect(Object.keys(merged.manifest.textures)).toHaveLength(5);
  });

  it('lists several obsolete files in sorted order', async () => {
    const old = await makeCheckablePack(root);
    const described = mergePack(emptyManifest(), await describeOnDisk(old, testRecord(old)));
    const base: Manifest = {
      ...described.manifest,
      files: Object.fromEntries(Object.entries(described.manifest.files).reverse()),
    };
    const next = await makeCheckablePack(root, old.gltf, {
      baseColor: { salt: 1 },
      normal: { salt: 2 },
      orm: { salt: 3 },
    });
    const { obsolete } = mergePack(base, await describeOnDisk(next, testRecord(next)));
    expect(obsolete).toEqual(
      [old.textures.baseColor, old.textures.normal, old.textures.orm].sort(),
    );
  });

  it('does not change the manifest it was given', async () => {
    const old = await makeCheckablePack(root);
    const base = mergePack(emptyManifest(), await describeOnDisk(old, testRecord(old))).manifest;
    const before = structuredClone(base);
    const next = await makeCheckablePack(root, old.gltf, { baseColor: { salt: 9 } });
    mergePack(base, await describeOnDisk(next, testRecord(next)));
    expect(base).toEqual(before);
  });
});

describe('verifyFiles (the hash chain)', () => {
  it('passes a pack written by a build', async () => {
    const { manifest } = await committed();
    expect(await verifyFiles(root, manifest)).toEqual([]);
    expect(await verifyFiles(root, await loadManifest())).toEqual([]);
  });

  it('notices a changed byte', async () => {
    const { manifest } = await committed();
    const file = path.join(root, 'characters/test.bin');
    const bytes = await readFile(file);
    bytes[3] ^= 0x01;
    await writeFile(file, bytes);
    expect(await verifyFiles(root, manifest)).toEqual([
      'characters/test.bin does not match its manifest hash',
    ]);
  });

  it('notices a truncated file by its size and its hash', async () => {
    const { manifest } = await committed();
    await truncate(path.join(root, 'characters/test.bin'), 10);
    expect(await verifyFiles(root, manifest)).toEqual([
      'characters/test.bin is 10 bytes, the manifest says 3600',
      'characters/test.bin does not match its manifest hash',
    ]);
  });

  it('notices a file with extra bytes by its size and its hash', async () => {
    const { manifest } = await committed();
    await appendFile(path.join(root, 'characters/test.bin'), 'x');
    expect(await verifyFiles(root, manifest)).toEqual([
      'characters/test.bin is 3601 bytes, the manifest says 3600',
      'characters/test.bin does not match its manifest hash',
    ]);
  });

  it('notices a missing file', async () => {
    const { manifest, pack } = await committed();
    await rm(path.join(root, pack.textures.tintMask));
    expect(await verifyFiles(root, manifest)).toEqual([
      `${pack.textures.tintMask} is in the manifest but missing on disk`,
    ]);
  });

  it('notices a file the manifest does not list', async () => {
    const { manifest } = await committed();
    await writeFile(path.join(root, 'characters/stray.bin'), 'x');
    expect(await verifyFiles(root, manifest)).toEqual([
      'characters/stray.bin is on disk but not in the manifest (stray file)',
    ]);
  });

  it('does not count the manifest itself as a stray file', async () => {
    const { manifest } = await committed();
    expect(await readFile(path.join(root, MANIFEST_NAME), 'utf8')).toBe(
      serialiseManifest(manifest),
    );
    expect(await verifyFiles(root, manifest)).toEqual([]);
  });

  it('notices a symbolic link', async () => {
    const { manifest } = await committed();
    await symlink('test.bin', path.join(root, 'characters/link.bin'));
    expect(await verifyFiles(root, manifest)).toEqual([
      'characters/link.bin is not a regular file',
    ]);
  });

  it('reports a listed file that cannot be read, by name, instead of throwing, and judges the others', async () => {
    const { manifest, pack } = await committed();
    await rm(path.join(root, pack.textures.orm));
    await mkdir(path.join(root, pack.textures.orm));
    await rm(path.join(root, pack.textures.tintMask));
    const findings = await verifyFiles(root, manifest);
    expect(findings).toHaveLength(2);
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`${pack.textures.orm} cannot be read (EISDIR`),
        `${pack.textures.tintMask} is in the manifest but missing on disk`,
      ]),
    );
  });

  it('reports a listed file that links to itself both as unreadable and as not a regular file', async () => {
    const { manifest } = await committed();
    await rm(path.join(root, 'characters/test.bin'));
    await symlink('test.bin', path.join(root, 'characters/test.bin'));
    expect(await verifyFiles(root, manifest)).toEqual([
      expect.stringContaining('characters/test.bin cannot be read (ELOOP'),
      'characters/test.bin is not a regular file',
    ]);
  });

  it('reports a listed file that is a named pipe both as unreadable and as not a regular file, without waiting for it', async () => {
    const { manifest } = await committed();
    const file = path.join(root, 'characters/test.bin');
    await rm(file);
    await makePipe(file);
    expect(await runWatched(file, () => verifyFiles(root, manifest))).toEqual({
      result: [
        'characters/test.bin cannot be read (it is a named pipe, not a regular file)',
        'characters/test.bin is not a regular file',
      ],
      waited: false,
    });
  }, 20_000);

  it('notices a texture that is not named after its content hash', async () => {
    const { manifest, pack } = await committed();
    const old = pack.textures.orm;
    const renamed = 'tex/0000000000000000.ktx2';
    await rename(path.join(root, old), path.join(root, renamed));
    manifest.files[renamed] = manifest.files[old];
    manifest.textures[renamed] = manifest.textures[old];
    delete manifest.files[old];
    delete manifest.textures[old];
    const entry = manifest.packs[pack.gltf];
    entry.files = entry.files.map((file) => (file === old ? renamed : file));
    expect(await verifyFiles(root, manifest)).toEqual([
      `texture ${renamed} is not named after its content hash`,
    ]);
  });

  it('notices a texture entry that disagrees with its file entry', async () => {
    const { manifest, pack } = await committed();
    manifest.textures[pack.textures.orm].bytes += 1;
    expect(await verifyFiles(root, manifest)).toEqual([
      `texture ${pack.textures.orm} disagrees with its file entry`,
    ]);
    manifest.textures[pack.textures.orm].bytes -= 1;
    manifest.textures[pack.textures.orm].sha256 = 'f'.repeat(64);
    expect(await verifyFiles(root, manifest)).toEqual([
      `texture ${pack.textures.orm} disagrees with its file entry`,
    ]);
  });

  it('notices a texture entry with no file entry', async () => {
    const { manifest, pack } = await committed();
    delete manifest.files[pack.textures.orm];
    expect(await verifyFiles(root, manifest)).toContain(
      `texture ${pack.textures.orm} has an entry but is not in the manifest files`,
    );
  });

  it('reports a texture entry named like an Object property instead of crashing', async () => {
    const { manifest, pack } = await committed();
    Object.assign(manifest.textures, { constructor: manifest.textures[pack.textures.orm] });
    expect(await verifyFiles(root, manifest)).toContain(
      'texture constructor has an entry but is not in the manifest files',
    );
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'notices a stray file named %s',
    async (name) => {
      const { manifest } = await committed();
      await writeFile(path.join(root, name), 'x');
      expect(await verifyFiles(root, manifest)).toEqual([
        `${name} is on disk but not in the manifest (stray file)`,
      ]);
    },
  );

  it('notices a pack that lists a file named like an Object property', async () => {
    const { manifest, pack } = await committed();
    manifest.packs[pack.gltf].files.push('toString');
    expect(await verifyFiles(root, manifest)).toEqual([
      `pack ${pack.gltf} lists toString, which is not in the manifest files`,
    ]);
  });

  it('notices a tex/ file with no texture entry', async () => {
    const { manifest, pack } = await committed();
    delete manifest.textures[pack.textures.orm];
    expect(await verifyFiles(root, manifest)).toEqual([
      `${pack.textures.orm} is in tex/ but has no texture entry in the manifest`,
    ]);
  });

  it('notices a pack that does not list its own file', async () => {
    const { manifest, pack } = await committed();
    const entry = manifest.packs[pack.gltf];
    entry.files = entry.files.filter((file) => file !== pack.gltf);
    expect(await verifyFiles(root, manifest)).toContain(
      `pack ${pack.gltf} does not list its own file`,
    );
  });

  it('notices a pack that lists a file the manifest does not have', async () => {
    const { manifest, pack } = await committed();
    manifest.packs[pack.gltf].files.push('characters/ghost.bin');
    expect(await verifyFiles(root, manifest)).toEqual([
      `pack ${pack.gltf} lists characters/ghost.bin, which is not in the manifest files`,
    ]);
  });

  it('notices files that no pack uses', async () => {
    const { manifest, pack } = await committed();
    manifest.packs = {};
    const findings = await verifyFiles(root, manifest);
    expect(findings).toContain(`${pack.gltf} is not used by any pack`);
    expect(findings).toHaveLength(Object.keys(manifest.files).length);
  });
});
