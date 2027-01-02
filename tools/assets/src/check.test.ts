import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Document } from '@gltf-transform/core';
import { type PackChecks, checkRuntimeAssets } from './check';
import {
  type BuildRecord,
  MANIFEST_NAME,
  type Manifest,
  emptyManifest,
  parseManifest,
  serialiseManifest,
} from './manifest';
import { sha256Hex } from './maps';
import {
  type TestPack,
  commitPack,
  makeCheckablePack,
  savePack,
  setVertexCount,
  testRecord,
  tinyChecks,
} from './packTesting';
import { makePipe, runWatched } from './pipeTesting';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'sw-check-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = (checks: PackChecks = tinyChecks) =>
  checkRuntimeAssets(root, async (target) => (target === 'tiny' ? checks : undefined));

type Damage = (pack: TestPack, record: BuildRecord) => Promise<void> | void;

/** A committed pack and manifest; `damage` changes the pack or its record before they are written. */
async function built(damage?: Damage): Promise<TestPack> {
  const pack = await makeCheckablePack(root);
  const record = testRecord(pack);
  await damage?.(pack, record);
  await savePack(pack);
  await commitPack(pack, record);
  return pack;
}

describe('assets:check on a runtime folder', () => {
  it('accepts a complete pack (the control every other case is measured against)', async () => {
    await built();
    expect(await run()).toEqual({ findings: [] });
  });

  it('reads a committed pack into a decoded document for the extra hook (the build and CI share it)', async () => {
    await built();
    const seen: number[] = [];
    const extra = (_json: unknown, decoded?: Document) => {
      seen.push(decoded?.getRoot().listNodes().length ?? -1);
      return decoded ? [] : ['no decoded pack'];
    };
    expect(await run({ ...tinyChecks, extra })).toEqual({ findings: [] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThan(0);
  });

  it('reports a folder with no assets, or no folder at all, as nothing committed', async () => {
    expect(await run()).toEqual({ findings: [], note: 'no runtime assets committed' });
    const missing = await checkRuntimeAssets(path.join(root, 'absent'), async () => tinyChecks);
    expect(missing).toEqual({ findings: [], note: 'no runtime assets committed' });
  });

  it('fails files that have no manifest, naming the first five', async () => {
    await writeFile(path.join(root, 'a.bin'), 'x');
    expect((await run()).findings).toEqual([
      `runtime assets exist without a ${MANIFEST_NAME}: a.bin`,
    ]);
    for (const name of ['b', 'c', 'd', 'e', 'f']) {
      await writeFile(path.join(root, `${name}.bin`), 'x');
    }
    expect((await run()).findings).toEqual([
      `runtime assets exist without a ${MANIFEST_NAME}: a.bin, b.bin, c.bin, d.bin, e.bin, ...`,
    ]);
  });

  it('turns a broken manifest into a finding instead of a crash', async () => {
    await writeFile(path.join(root, MANIFEST_NAME), '{');
    expect((await run()).findings).toEqual([`${MANIFEST_NAME} is not valid JSON`]);
    await writeFile(path.join(root, MANIFEST_NAME), '{"version":2}');
    expect((await run()).findings).toEqual([`${MANIFEST_NAME} version must be 1`]);
  });

  describe('damage after the manifest was written (hash chain)', () => {
    it.each([
      [
        'a flipped byte in a buffer',
        async (pack: TestPack) => {
          const file = path.join(root, path.posix.dirname(pack.gltf), 'test.bin');
          const bytes = await readFile(file);
          bytes[0] ^= 0xff;
          await writeFile(file, bytes);
        },
        /characters\/test\.bin does not match its manifest hash/,
      ],
      [
        'a deleted texture',
        (pack: TestPack) => rm(path.join(root, pack.textures.normal)),
        /tex\/[0-9a-f]{16}\.ktx2 is in the manifest but missing on disk/,
      ],
      [
        'a stray file',
        () => writeFile(path.join(root, 'stray.txt'), 'x'),
        /stray\.txt is on disk but not in the manifest \(stray file\)/,
      ],
    ])('notices %s', async (_name, damage, expected) => {
      const pack = await built();
      expect((await run()).findings).toEqual([]);
      await damage(pack);
      expect((await run()).findings.some((finding) => expected.test(finding))).toBe(true);
    });
  });

  describe('damage that is consistent with the manifest, so only its own gate can notice', () => {
    it.each<[string, Damage, RegExp | RegExp[]]>([
      [
        'G11: a required extension removed',
        (pack) => {
          pack.json.extensionsRequired = ['EXT_meshopt_compression'];
        },
        /characters\/test\.gltf: KHR_texture_basisu is not in extensionsRequired/,
      ],
      [
        'G11: a texture embedded in the glTF',
        (pack) => {
          pack.json.images![0] = { bufferView: 0, mimeType: 'image/png' };
        },
        [
          /characters\/test\.gltf: image 0 is embedded/,
          // the texture the glTF no longer references is left on disk
          /is on disk but not in the manifest \(stray file\)/,
        ],
      ],
      [
        'G3: an orphan node under Parts',
        (pack) => {
          pack.json.nodes!.push({ name: 'extra_part' });
          pack.json.nodes![2].children!.push(5);
        },
        /characters\/test\.gltf: orphan node "extra_part" under Parts is not in the catalog/,
      ],
      [
        'G2: a LOD over its triangle budget',
        (pack) => setVertexCount(pack, 13_000 * 3),
        /characters\/test\.gltf: lod0: 13000 triangles exceed the budget of 12000/,
      ],
      [
        'G5: a renamed rig joint',
        (pack) => {
          pack.json.nodes![1].name = 'j00_hips';
        },
        [
          /characters\/test\.gltf: rig joint "j00_root" found 0 times, expected once/,
          /"body_lod0": skin joints differ from the lod0 joints of the rig contract/,
        ],
      ],
      [
        'G8: a blank map in the build record',
        (pack, record) => {
          record.textures[pack.textures.baseColor].std = [0, 0, 0];
        },
        /texture tex\/[0-9a-f]{16}\.ktx2: baseColor map is blank/,
      ],
      [
        'G8: a tint mask with an empty channel in the build record',
        (pack, record) => {
          record.textures[pack.textures.tintMask].coverage = [1, 0, 1];
        },
        /tintMask channel G is empty/,
      ],
      [
        'a texture recorded under another slot than the pack uses it for',
        (pack, record) => {
          record.textures[pack.textures.baseColor].slot = 'normal';
        },
        /is recorded as a normal map but the pack uses it as baseColor/,
      ],
      [
        'G9: a measured texel density below the minimum',
        (_pack, record) => {
          record.density[0].pxPerMetre = 49;
        },
        /characters\/test\.gltf: "body_lod0" material "mat_body": 49 px\/m is below the 50 px\/m minimum for lod0/,
      ],
      [
        'G1: a single file over 6 MiB',
        async (pack) => {
          // Padded, not replaced: the buffer still holds the data it declares, so only its size is wrong.
          const file = path.join(root, path.posix.dirname(pack.gltf), 'test.bin');
          const padded = new Uint8Array(6 * 1024 * 1024 + 1);
          padded.set(await readFile(file));
          await writeFile(file, padded);
        },
        /characters\/test\.bin is 6\.00 MiB, over the 6\.00 MiB single-file limit/,
      ],
      [
        'a target with no checks',
        (_pack, record) => {
          record.target = 'unknown';
        },
        /no checks are defined for target "unknown"/,
      ],
      [
        'G11: a glTF that its loader cannot read',
        (pack) => {
          Object.assign(pack.json, { cameras: [{}] });
        },
        /characters\/test\.gltf: the glTF loader cannot read this pack \(.+\)/,
      ],
      [
        'G11: a glTF that its loader cannot read, so no later gate is run on it (its target has no checks)',
        (pack, record) => {
          Object.assign(pack.json, { cameras: [{}] });
          record.target = 'unknown';
        },
        /characters\/test\.gltf: the glTF loader cannot read this pack \(.+\)/,
      ],
    ])('notices %s', async (_name, damage, expected) => {
      await built(damage);
      const { findings } = await run();
      const patterns = [expected].flat();
      expect(findings).toHaveLength(patterns.length);
      for (const pattern of patterns)
        expect(findings).toContainEqual(expect.stringMatching(pattern));
    });

    it('notices a manifest entry that lists a file the pack does not use', async () => {
      const pack = await built();
      const extra = new TextEncoder().encode('extra');
      await writeFile(path.join(root, 'characters/extra.bin'), extra);
      const manifest = parseManifest(await readFile(path.join(root, MANIFEST_NAME), 'utf8'));
      manifest.files['characters/extra.bin'] = { bytes: extra.length, sha256: sha256Hex(extra) };
      manifest.packs[pack.gltf].files.push('characters/extra.bin');
      await writeFile(path.join(root, MANIFEST_NAME), serialiseManifest(manifest));
      expect((await run()).findings).toEqual([
        `${pack.gltf}: its manifest entry lists characters/extra.bin, which the pack does not use`,
      ]);
    });

    it('notices a pack that uses a file its manifest entry does not list', async () => {
      const pack = await built();
      const manifest = parseManifest(await readFile(path.join(root, MANIFEST_NAME), 'utf8'));
      const entry = manifest.packs[pack.gltf];
      entry.files = entry.files.filter((file) => file !== pack.textures.orm);
      await writeFile(path.join(root, MANIFEST_NAME), serialiseManifest(manifest));
      expect((await run()).findings).toContainEqual(
        `${pack.gltf}: uses ${pack.textures.orm}, which its manifest entry does not list`,
      );
    });

    it('notices a texture the manifest has no entry for', async () => {
      const pack = await built();
      const manifest = parseManifest(await readFile(path.join(root, MANIFEST_NAME), 'utf8'));
      delete manifest.textures[pack.textures.orm];
      await writeFile(path.join(root, MANIFEST_NAME), serialiseManifest(manifest));
      expect((await run()).findings).toContainEqual(
        `${pack.gltf}: texture ${pack.textures.orm} has no entry in the manifest`,
      );
    });
  });

  describe('damage whose hashes were brought up to date, so only the gate of its own kind can notice', () => {
    /** Changes the pack or its manifest, then rewrites the manifest's hashes of the files that changed. */
    async function rehashed(change: (pack: TestPack, manifest: Manifest) => Promise<void> | void) {
      const pack = await built();
      const manifest = parseManifest(await readFile(path.join(root, MANIFEST_NAME), 'utf8'));
      await change(pack, manifest);
      await savePack(pack);
      for (const file of [pack.gltf, 'characters/test.bin']) {
        const bytes = await readFile(path.join(root, file));
        manifest.files[file] = { bytes: bytes.length, sha256: sha256Hex(bytes) };
      }
      await writeFile(path.join(root, MANIFEST_NAME), serialiseManifest(manifest));
      return pack;
    }
    const recordedDensity = (manifest: Manifest) => manifest.packs['characters/test.gltf'].density;

    it('accepts a change that leaves the pack whole (the control for the cases below)', async () => {
      await rehashed(() => undefined);
      expect(await run()).toEqual({ findings: [] });
    });

    it.each<[string, (pack: TestPack, manifest: Manifest) => Promise<void> | void, RegExp[]]>([
      [
        'G11: a one-byte .bin',
        () => writeFile(path.join(root, 'characters/test.bin'), new Uint8Array(1)),
        [
          /characters\/test\.gltf: buffer file characters\/test\.bin has 1 bytes, but buffer 0 declares 3600/,
        ],
      ],
      [
        'G11: a glTF without an asset',
        (pack) => {
          delete pack.json.asset;
        },
        [/^characters\/test\.gltf: asset\.version must be "2\.0"$/],
      ],
      [
        'G11: a buffer view over a buffer that does not exist',
        (pack) => {
          pack.json.bufferViews![0].buffer = 7;
        },
        [/^characters\/test\.gltf: buffer view 0: buffer 7 does not exist$/],
      ],
      [
        'G11: a texture over an image that does not exist',
        (pack) => {
          pack.json.textures![0].extensions = { KHR_texture_basisu: { source: 9 } };
        },
        [/^characters\/test\.gltf: texture 0: image 9 does not exist$/],
      ],
      [
        'G11: a glTF whose root is not an object',
        (pack) => {
          pack.json = null as unknown as TestPack['json'];
        },
        [/^characters\/test\.gltf: is not glTF JSON/],
      ],
      [
        'G8: a material without its occlusion texture in the committed glTF',
        (pack) => {
          delete pack.json.materials![0].occlusionTexture;
        },
        [/^characters\/test\.gltf: material "mat_body" has no occlusion texture$/],
      ],
      [
        'G8: no material on any primitive',
        (pack) => {
          delete pack.json.meshes![0].primitives[0].material;
        },
        [
          /characters\/test\.gltf: mesh "0" primitive 0 has no material/,
          /"body_lod0" material "mat_body": the pack has 0 primitives and the manifest records 1 density measurement/,
        ],
      ],
      [
        'G9: every density measurement removed from the manifest',
        (_pack, manifest) => {
          recordedDensity(manifest).length = 0;
        },
        [
          /"body_lod0" material "mat_body": the pack has 1 primitive and the manifest records 0 density measurements/,
          /no texel density was measured for materials matching \/\^mat_body\$\/ in lod0 \(the minimum is 50 px\/m\)/,
        ],
      ],
      [
        'G9: a measurement for a node the pack does not have',
        (_pack, manifest) => {
          recordedDensity(manifest).push({
            node: 'ghost_lod0',
            band: 'lod0',
            material: 'mat_body',
            pxPerMetre: 99,
            triangles: 5,
          });
        },
        [
          /"ghost_lod0" material "mat_body": the pack has 0 primitives and the manifest records 1 density measurement/,
        ],
      ],
      [
        'G8: the normal map also read as the ORM map through a second image entry',
        (pack) => {
          pack.json.images![1].uri = pack.json.images![2].uri;
        },
        [
          /its manifest entry lists tex\/[0-9a-f]{16}\.ktx2, which the pack does not use/,
          /is recorded as a orm map but the pack uses it as normal and orm/,
        ],
      ],
      [
        'the recorded width of a texture',
        (pack, manifest) => {
          manifest.textures[pack.textures.baseColor].width = 4096;
        },
        [
          /the manifest records tex\/[0-9a-f]{16}\.ktx2 as 4096x16, 5 mip levels, etc1s but the file is 16x16, 5 mip levels, etc1s/,
        ],
      ],
      [
        'the recorded level count of a texture',
        (pack, manifest) => {
          manifest.textures[pack.textures.normal].levels = 12;
        },
        [
          /the manifest records tex\/[0-9a-f]{16}\.ktx2 as 16x16, 12 mip levels, uastc but the file is 16x16, 5 mip levels, uastc/,
        ],
      ],
      [
        'the recorded compression model of a texture',
        (pack, manifest) => {
          manifest.textures[pack.textures.orm].model = 'uastc';
        },
        [
          /the manifest records tex\/[0-9a-f]{16}\.ktx2 as 16x16, 5 mip levels, uastc but the file is 16x16, 5 mip levels, etc1s/,
        ],
      ],
    ])('notices %s', async (_name, change, expected) => {
      await rehashed(change);
      const { findings } = await run();
      expect(findings).toHaveLength(expected.length);
      for (const pattern of expected)
        expect(findings).toContainEqual(expect.stringMatching(pattern));
    });

    it('fails closed when a gate cannot evaluate a pack: the pack is named and the error shown', async () => {
      await rehashed((pack) => {
        pack.json.meshes![0].primitives[0].mode = 1;
      });
      expect((await run()).findings).toEqual([
        'characters/test.gltf: the checker could not evaluate this pack (Error: mesh 0 is not a triangle list)',
      ]);
    });
  });

  describe('a pack the checker could not evaluate', () => {
    it('does not stop the packs after it, and reports every one', async () => {
      const a = await makeCheckablePack(root);
      const weak = testRecord(a);
      weak.density[0].pxPerMetre = 10;
      await commitPack(a, weak);
      const b = await makeCheckablePack(root, 'characters/b.gltf');
      await commitPack(
        b,
        testRecord(b, 'broken'),
        parseManifest(await readFile(path.join(root, MANIFEST_NAME), 'utf8')),
      );

      const { findings } = await checkRuntimeAssets(root, async (target) => {
        if (target === 'broken') throw new RangeError('the checks of "broken" are unavailable');
        return tinyChecks;
      });

      expect(findings).toHaveLength(2);
      expect(findings).toContainEqual(
        'characters/b.gltf: the checker could not evaluate this pack (RangeError: the checks of "broken" are unavailable)',
      );
      expect(findings).toContainEqual(
        'characters/test.gltf: "body_lod0" material "mat_body": 10 px/m is below the 50 px/m minimum for lod0',
      );
    });

    it.each<[string, unknown, string]>([
      ['an error', new TypeError('bad table'), 'TypeError: bad table'],
      ['a string', 'boom', 'boom'],
      ['nothing', undefined, 'undefined'],
    ])('names what was thrown when it is %s', async (_name, thrown, shown) => {
      await built();
      const { findings } = await checkRuntimeAssets(root, async () => {
        throw thrown;
      });
      expect(findings).toEqual([
        `characters/test.gltf: the checker could not evaluate this pack (${shown})`,
      ]);
    });
  });

  describe('two packs', () => {
    it('lets two packs share an atlas: it is one file and one manifest entry', async () => {
      const a = await built();
      const b = await makeCheckablePack(root, 'characters/b.gltf');
      const manifest = await commitPack(
        b,
        testRecord(b),
        parseManifest(await readFile(path.join(root, MANIFEST_NAME), 'utf8')),
      );
      expect(b.textures).toEqual(a.textures);
      expect(Object.keys(manifest.packs).sort()).toEqual([
        'characters/b.gltf',
        'characters/test.gltf',
      ]);
      expect(Object.keys(manifest.textures)).toHaveLength(4);
      expect((await run()).findings).toEqual([]);
    });

    it('fails the same source image encoded twice as a duplicated atlas', async () => {
      const a = await built();
      const b = await makeCheckablePack(root, 'characters/b.gltf', { baseColor: { salt: 99 } });
      const recordB = testRecord(b);
      const recordA = testRecord(a);
      recordB.textures[b.textures.baseColor].sourceSha256 =
        recordA.textures[a.textures.baseColor].sourceSha256;
      await commitPack(
        b,
        recordB,
        parseManifest(await readFile(path.join(root, MANIFEST_NAME), 'utf8')),
      );
      expect(b.textures.baseColor).not.toBe(a.textures.baseColor);
      const { findings } = await run();
      expect(findings).toEqual([
        expect.stringMatching(
          /tex\/[0-9a-f]{16}\.ktx2 duplicates tex\/[0-9a-f]{16}\.ktx2 \(the same baseColor source image\)/,
        ),
      ]);
    });
  });
});

describe('assets:check around the runtime folder', () => {
  const folder = () => path.join(root, 'assets');
  const sibling = (name: string) => path.join(root, name);
  const check = () =>
    checkRuntimeAssets(folder(), async (target) => (target === 'tiny' ? tinyChecks : undefined));
  const drop = (entry: string) =>
    `${entry} is left over from a promotion that did not finish: delete it`;
  const keep = (entry: string) =>
    `${entry} is left over from a promotion that did not finish, and assets does not pass the checks: ` +
    'keep it until it does, it may be the only good copy';
  /** A complete generation in a folder next to the runtime folder. */
  async function generation(name: string): Promise<void> {
    const pack = await makeCheckablePack(sibling(name));
    await commitPack(pack, testRecord(pack));
  }
  /** Flip one byte of a generation's buffer: its files no longer match its manifest. */
  async function damage(name: string): Promise<void> {
    const file = path.join(sibling(name), 'characters/test.bin');
    const bytes = await readFile(file);
    bytes[3] ^= 0x01;
    await writeFile(file, bytes);
  }

  it('fails a folder that holds nothing but a link: a link is not "no runtime assets"', async () => {
    await mkdir(folder());
    await symlink(sibling('elsewhere'), path.join(folder(), 'x.bin'));
    expect(await check()).toEqual({
      findings: ['runtime assets exist without a manifest.json: x.bin'],
    });
  });

  it('fails a dangling link that stands where the manifest should be', async () => {
    await mkdir(folder());
    await symlink(sibling('elsewhere'), path.join(folder(), MANIFEST_NAME));
    expect(await check()).toEqual({
      findings: ['runtime assets exist without a manifest.json: manifest.json'],
    });
  });

  it('counts files and links together, in name order, and names the first five', async () => {
    await mkdir(folder());
    for (const name of ['a.bin', 'c.bin']) await writeFile(path.join(folder(), name), 'x');
    for (const name of ['b.bin', 'd.bin', 'e.bin', 'f.bin']) {
      await symlink(sibling('elsewhere'), path.join(folder(), name));
    }
    expect(await check()).toEqual({
      findings: [
        'runtime assets exist without a manifest.json: a.bin, b.bin, c.bin, d.bin, e.bin, ...',
      ],
    });
  });

  it('fails a link in the place of the runtime folder without looking through it', async () => {
    await mkdir(sibling('real'));
    await writeFile(path.join(sibling('real'), 'x.bin'), 'behind the link');
    await symlink(sibling('real'), folder());
    expect(await check()).toEqual({
      findings: ['assets is a link; the runtime folder must be a real folder'],
    });
  });

  it('fails a generation a promotion left next to a good runtime folder, and nothing else', async () => {
    const pack = await makeCheckablePack(folder());
    await commitPack(pack, testRecord(pack));
    expect(await check()).toEqual({ findings: [] });

    await mkdir(sibling('assets.next-0a1b2c3d'));
    expect(await check()).toEqual({
      findings: [
        'assets.next-0a1b2c3d is left over from a promotion that did not finish: delete it',
      ],
    });
  });

  it('fails a generation left next to an empty runtime folder, instead of calling it "no runtime assets"', async () => {
    await mkdir(folder());
    await mkdir(sibling('assets.next-0a1b2c3d'));
    expect(await check()).toEqual({ findings: [keep('assets.next-0a1b2c3d')] });
  });

  it('fails a missing runtime folder whose old generation is parked next to it, and says how to put it back', async () => {
    await mkdir(sibling('assets.previous-aabbccdd'));
    expect(await check()).toEqual({
      findings: [
        'assets is missing and assets.previous-aabbccdd holds the generation it replaced: ' +
          'rename assets.previous-aabbccdd back to assets',
      ],
    });
  });

  it('keeps reporting a leftover when the manifest is broken', async () => {
    await mkdir(folder());
    await writeFile(path.join(folder(), MANIFEST_NAME), '{"version": 1,');
    await mkdir(sibling('assets.next-0a1b2c3d'));
    expect(await check()).toEqual({
      findings: [keep('assets.next-0a1b2c3d'), 'manifest.json is not valid JSON'],
    });
  });

  describe('a leftover generation is asked to be deleted only once the runtime folder beside it passes', () => {
    it('lists what a promotion left next to a link in the place of the runtime folder', async () => {
      await mkdir(sibling('real'));
      await symlink(sibling('real'), folder());
      await mkdir(sibling('assets.next-0a1b2c3d'));
      await mkdir(sibling('assets.previous-aabbccdd'));
      expect(await check()).toEqual({
        findings: [
          'assets is a link; the runtime folder must be a real folder',
          keep('assets.next-0a1b2c3d'),
          keep('assets.previous-aabbccdd'),
        ],
      });
    });

    it('keeps a parked generation next to a manifest that lists no pack: that folder is not a generation', async () => {
      await mkdir(folder());
      await writeFile(path.join(folder(), MANIFEST_NAME), serialiseManifest(emptyManifest()));
      await generation('assets.previous-aabbccdd');
      expect(await check()).toEqual({ findings: [keep('assets.previous-aabbccdd')] });
    });

    it('reports a manifest that cannot be read instead of throwing, and keeps the parked generation beside it', async () => {
      await mkdir(path.join(folder(), MANIFEST_NAME), { recursive: true });
      await generation('assets.previous-aabbccdd');
      expect(await check()).toEqual({
        findings: [
          keep('assets.previous-aabbccdd'),
          expect.stringMatching(/^manifest\.json cannot be read \(EISDIR/),
        ],
      });
    });

    it('leaves the choice to you when two generations stand in for a missing folder, and deletes nothing first', async () => {
      await generation('assets.next-0a1b2c3d');
      await generation('assets.previous-aabbccdd');
      await damage('assets.previous-aabbccdd');
      expect(await check()).toEqual({
        findings: [
          'assets is missing and 2 generations are left next to it ' +
            '(assets.next-0a1b2c3d, assets.previous-aabbccdd); only one of them can be assets: ' +
            'rename the one to keep and run assets:check, which then says which of the others ' +
            'are safe to delete',
        ],
      });
    });

    it('leaves the choice to you for the two generations a promotion left between its two renames, which share one token', async () => {
      await generation('assets.next-0a1b2c3d');
      await generation('assets.previous-0a1b2c3d');
      expect(await check()).toEqual({
        findings: [
          'assets is missing and 2 generations are left next to it ' +
            '(assets.next-0a1b2c3d, assets.previous-0a1b2c3d); only one of them can be assets: ' +
            'rename the one to keep and run assets:check, which then says which of the others ' +
            'are safe to delete',
        ],
      });
    });

    it('then judges the folder it was renamed to: "delete it" comes only when that one passes', async () => {
      await generation('assets.next-0a1b2c3d');
      await generation('assets.previous-aabbccdd');
      await damage('assets.previous-aabbccdd');

      await rename(sibling('assets.previous-aabbccdd'), folder());
      const wrong = await check();
      expect(wrong.findings[0]).toBe(keep('assets.next-0a1b2c3d'));
      expect(wrong.findings).toContain('characters/test.bin does not match its manifest hash');
      expect(wrong.findings.filter((finding) => finding.endsWith(': delete it'))).toEqual([]);

      await rename(folder(), sibling('assets.previous-aabbccdd'));
      await rename(sibling('assets.next-0a1b2c3d'), folder());
      expect(await check()).toEqual({ findings: [drop('assets.previous-aabbccdd')] });
    });

    it('says the one staged generation that is left should be renamed and checked, not deleted', async () => {
      await generation('assets.next-0a1b2c3d');
      expect(await check()).toEqual({
        findings: [
          'assets is missing and assets.next-0a1b2c3d holds the generation a promotion was ' +
            'staging: rename assets.next-0a1b2c3d to assets and run assets:check on it',
        ],
      });
    });

    it('does the same next to a file in the place of the runtime folder', async () => {
      await writeFile(folder(), 'not a folder');
      await mkdir(sibling('assets.previous-aabbccdd'));
      expect(await check()).toEqual({
        findings: [
          'assets is not a folder; the runtime folder must be a real folder',
          keep('assets.previous-aabbccdd'),
        ],
      });
    });

    it('keeps every parked generation next to an empty runtime folder: no live pack makes them leftovers', async () => {
      await mkdir(folder());
      await mkdir(sibling('assets.previous-aabbccdd'));
      await mkdir(sibling('assets.previous-11223344'));
      expect(await check()).toEqual({
        findings: [keep('assets.previous-11223344'), keep('assets.previous-aabbccdd')],
      });
    });

    it('keeps one next to a runtime folder whose manifest is broken', async () => {
      await mkdir(folder());
      await writeFile(path.join(folder(), MANIFEST_NAME), '{"version": 1,');
      await mkdir(sibling('assets.previous-aabbccdd'));
      expect(await check()).toEqual({
        findings: [keep('assets.previous-aabbccdd'), 'manifest.json is not valid JSON'],
      });
    });

    it('says "delete it" while the runtime folder passes, and keeps it the moment the folder does not', async () => {
      const pack = await makeCheckablePack(folder());
      await commitPack(pack, testRecord(pack));
      await mkdir(sibling('assets.previous-aabbccdd'));
      expect(await check()).toEqual({
        findings: [
          'assets.previous-aabbccdd is left over from a promotion that did not finish: delete it',
        ],
      });

      await rm(path.join(folder(), pack.textures.normal));
      const { findings } = await check();
      expect(findings[0]).toBe(keep('assets.previous-aabbccdd'));
      expect(findings.length).toBeGreaterThan(1);
    });
  });
});

describe('assets:check on an entry of the runtime folder that cannot be read', () => {
  const checksFor = async (target: string) => (target === 'tiny' ? tinyChecks : undefined);
  /**
   * What stands in the place of a file. Reading each one fails in its own way (EISDIR, ELOOP,
   * ENOENT), except a named pipe, which does not fail: it waits for a writer.
   */
  const replacements: Record<string, (file: string, folder: string) => Promise<void>> = {
    'a folder': async (file) => {
      await rm(file);
      await mkdir(file);
    },
    'a link to itself': async (file) => {
      await rm(file);
      await symlink(path.basename(file), file);
    },
    'a link to a folder': async (file, folder) => {
      await rm(file);
      await symlink(folder, file);
    },
    'a link to nothing': async (file) => {
      await rm(file);
      await symlink(path.join(root, 'nowhere'), file);
    },
    'a named pipe': async (file) => {
      await rm(file);
      await makePipe(file);
    },
  };

  it.each(Object.keys(replacements))(
    'reports %s in the place of each file of a pack as a finding that names it, never as an exception, and never waits for it',
    async (kind) => {
      const sample = await makeCheckablePack(path.join(root, 'sample'));
      const committed = await commitPack(sample, testRecord(sample));
      const names = [MANIFEST_NAME, ...Object.keys(committed.files)];
      expect(names).toHaveLength(7);

      const failures: string[] = [];
      for (const [index, name] of names.entries()) {
        const folder = path.join(root, `case-${index}`);
        const pack = await makeCheckablePack(folder);
        await commitPack(pack, testRecord(pack));
        const file = path.join(folder, name);
        await replacements[kind](file, folder);
        try {
          const { result, waited } = await runWatched(file, () =>
            checkRuntimeAssets(folder, checksFor),
          );
          if (waited) failures.push(`${name}: the check waited for something to open it`);
          else if (!result.findings.some((finding) => finding.includes(name))) {
            failures.push(`${name}: no finding names it`);
          }
        } catch (error) {
          failures.push(`${name}: threw ${(error as Error).message}`);
        }
      }
      expect(failures).toEqual([]);
    },
    60_000,
  );

  it('says what a named pipe is when it stands where the manifest should be, and does not wait for it', async () => {
    const folder = path.join(root, 'assets');
    const pack = await makeCheckablePack(folder);
    await commitPack(pack, testRecord(pack));
    const manifest = path.join(folder, MANIFEST_NAME);
    await rm(manifest);
    await makePipe(manifest);
    expect(await runWatched(manifest, () => checkRuntimeAssets(folder, checksFor))).toEqual({
      result: {
        findings: ['manifest.json cannot be read (it is a named pipe, not a regular file)'],
      },
      waited: false,
    });
  }, 20_000);
});
