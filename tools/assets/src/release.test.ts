import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkRuntimeAssets } from './check';
import { diskReader } from './files';
import { type PackCheck, checkRuntimePack } from './format';
import { type BuildRecord, ManifestError, emptyManifest, verifyFiles } from './manifest';
import type { MapSlot } from './materials';
import {
  type KtxOptions,
  type TestPack,
  commitPack,
  makeCheckablePack,
  snapshot,
  testRecord,
  tinyChecks,
} from './packTesting';
import { assembleTree, promoteTree, readManifest } from './release';

const checksFor = async (target: string) => (target === 'tiny' ? tinyChecks : undefined);

let scratch: string;
const at = (...parts: string[]) => path.join(scratch, ...parts);

beforeEach(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'sw-release-'));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

type Overrides = Partial<Record<MapSlot, KtxOptions>>;

interface Built {
  pack: TestPack;
  checked: PackCheck;
  record: BuildRecord;
}

/** What a build has in hand when it assembles: a pack written to `out`, as checked, with its record. */
async function build(
  out: string,
  gltf = 'characters/test.gltf',
  overrides: Overrides = {},
): Promise<Built> {
  const pack = await makeCheckablePack(out, gltf, overrides);
  return { pack, checked: await checkRuntimePack(gltf, diskReader(out)), record: testRecord(pack) };
}

/** Add one pack to a runtime folder the way a promotion leaves it: the files and their manifest. */
async function commitTo(
  root: string,
  gltf: string,
  overrides: Overrides = {},
  base = emptyManifest(),
) {
  const pack = await makeCheckablePack(root, gltf, overrides);
  return { pack, manifest: await commitPack(pack, testRecord(pack), base) };
}

const assemble = (built: Built, out: string, tree: string, base: string | null) =>
  assembleTree({
    out,
    tree,
    base,
    gltf: built.pack.gltf,
    pack: built.checked,
    record: built.record,
  });

const binOf = (pack: TestPack) => pack.gltf.replace(/\.gltf$/, '.bin');
const filesOf = (pack: TestPack) => [pack.gltf, binOf(pack), ...Object.values(pack.textures)];

/** Every file a tree holding these packs has, manifest included, in the order `snapshot` lists them. */
const namesOf = (...packs: TestPack[]) =>
  [...new Set([...packs.flatMap(filesOf), 'manifest.json'])].sort();

describe('readManifest', () => {
  it('is the empty manifest for a folder that has none, or that does not exist yet', async () => {
    await mkdir(at('bare'));
    await writeFile(at('bare', 'note.txt'), 'x');
    const empty = { version: 1, files: {}, textures: {}, packs: {} };
    expect(await readManifest(at('bare'))).toEqual(empty);
    expect(await readManifest(at('not-there-yet'))).toEqual(empty);
  });

  it('reads back the manifest a commit wrote', async () => {
    const { pack, manifest } = await commitTo(at('runtime'), 'characters/test.gltf');
    const read = await readManifest(at('runtime'));
    expect(read).toEqual(manifest);
    expect(Object.keys(read.packs)).toEqual(['characters/test.gltf']);
    expect(Object.keys(read.files)).toEqual(
      namesOf(pack).filter((name) => name !== 'manifest.json'),
    );
  });

  it('refuses a broken manifest instead of treating the folder as empty', async () => {
    await mkdir(at('broken'));
    await writeFile(at('broken', 'manifest.json'), '{"version": 1,');
    const reading = readManifest(at('broken'));
    await expect(reading).rejects.toBeInstanceOf(ManifestError);
    await expect(reading).rejects.toThrow('manifest.json is not valid JSON');
  });

  it('does not mistake an empty manifest file for a missing one', async () => {
    await mkdir(at('empty'));
    await writeFile(at('empty', 'manifest.json'), '');
    await expect(readManifest(at('empty'))).rejects.toThrow('manifest.json is not valid JSON');
  });

  it('does not hide a read error that is not "no such file"', async () => {
    await mkdir(at('odd', 'manifest.json'), { recursive: true });
    await expect(readManifest(at('odd'))).rejects.toMatchObject({ code: 'EISDIR' });
  });
});

describe('assembleTree', () => {
  it('lays out a new pack and nothing else, byte for byte, leaving the build folder alone', async () => {
    const built = await build(at('out'));
    await writeFile(at('out', 'notes.txt'), 'left over by the build');
    const before = await snapshot(at('out'));

    const assembly = await assemble(built, at('out'), at('tree'), null);

    const tree = await snapshot(at('tree'));
    expect(Object.keys(tree)).toEqual(namesOf(built.pack));
    expect(Object.keys(tree)).toHaveLength(7);
    for (const file of filesOf(built.pack)) expect(tree[file]).toBe(before[file]);
    expect(await snapshot(at('out'))).toEqual(before);
    expect(assembly.obsolete).toEqual([]);
    expect(assembly.described.key).toBe('characters/test.gltf');
    expect(Object.keys(assembly.manifest.packs)).toEqual(['characters/test.gltf']);
    expect(assembly.manifest.packs['characters/test.gltf']?.target).toBe('tiny');
    expect(await readManifest(at('tree'))).toEqual(assembly.manifest);
    expect(await verifyFiles(at('tree'), assembly.manifest)).toEqual([]);
  });

  it('keeps everything the base holds and adds the new pack', async () => {
    const other = await commitTo(at('base'), 'characters/other.gltf', { baseColor: { salt: 99 } });
    const before = await snapshot(at('base'));
    const built = await build(at('out'));

    const assembly = await assemble(built, at('out'), at('tree'), at('base'));

    const tree = await snapshot(at('tree'));
    expect(Object.keys(tree)).toEqual(namesOf(other.pack, built.pack));
    expect(Object.keys(assembly.manifest.textures)).toHaveLength(5);
    expect(Object.keys(assembly.manifest.packs)).toEqual([
      'characters/other.gltf',
      'characters/test.gltf',
    ]);
    expect(assembly.obsolete).toEqual([]);
    for (const file of filesOf(other.pack)) expect(tree[file]).toBe(before[file]);
    expect(await snapshot(at('base'))).toEqual(before);
    expect(await verifyFiles(at('tree'), assembly.manifest)).toEqual([]);
  });

  it('stores a texture that two packs share once', async () => {
    await commitTo(at('base'), 'characters/other.gltf');
    const built = await build(at('out'));

    const assembly = await assemble(built, at('out'), at('tree'), at('base'));

    expect(Object.keys(assembly.manifest.textures)).toEqual(
      Object.values(built.pack.textures).sort(),
    );
    expect(Object.keys(assembly.manifest.files)).toHaveLength(8);
    expect(Object.keys(await snapshot(at('tree')))).toHaveLength(9);
  });

  it('replaces a pack it already holds: files only the old version used go, files another pack uses stay', async () => {
    const old = await commitTo(at('base'), 'characters/test.gltf', {
      baseColor: { salt: 99 },
      normal: { salt: 98 },
    });
    const other = await commitTo(at('base'), 'characters/other.gltf', {}, old.manifest);
    const before = await snapshot(at('base'));
    const built = await build(at('out'));
    const out = await snapshot(at('out'));
    const retired = [old.pack.textures.baseColor, old.pack.textures.normal].sort();
    for (const file of retired) expect(Object.keys(before)).toContain(file);

    const assembly = await assemble(built, at('out'), at('tree'), at('base'));

    expect(assembly.obsolete).toEqual(retired);
    const tree = await snapshot(at('tree'));
    expect(Object.keys(tree)).toEqual(namesOf(built.pack, other.pack));
    for (const file of retired) {
      expect(Object.keys(tree)).not.toContain(file);
      expect(Object.keys(assembly.manifest.files)).not.toContain(file);
    }
    expect(tree['characters/test.gltf']).toBe(out['characters/test.gltf']);
    expect(tree['characters/test.gltf']).not.toBe(before['characters/test.gltf']);
    expect(await snapshot(at('base'))).toEqual(before);
    expect(await verifyFiles(at('tree'), assembly.manifest)).toEqual([]);
  });

  it('treats a base folder that does not exist yet like no base', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('not-there-yet'));
    expect(Object.keys(await snapshot(at('tree')))).toEqual(namesOf(built.pack));
    expect(assembly.obsolete).toEqual([]);
  });

  it('never deletes what it does not know: a stray file of the base reaches the tree, where the check names it', async () => {
    await mkdir(at('base'));
    await writeFile(at('base', 'stray.txt'), 'someone left this here');
    const built = await build(at('out'));

    const assembly = await assemble(built, at('out'), at('tree'), at('base'));

    expect(Object.keys(await snapshot(at('tree')))).toEqual(
      ['stray.txt', ...namesOf(built.pack)].sort(),
    );
    expect(await verifyFiles(at('tree'), assembly.manifest)).toEqual([
      'stray.txt is on disk but not in the manifest (stray file)',
    ]);
  });

  it('is not stopped by an obsolete file that is already gone from the base', async () => {
    const old = await commitTo(at('base'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    await rm(at('base', old.pack.textures.baseColor));
    const built = await build(at('out'));

    const assembly = await assemble(built, at('out'), at('tree'), at('base'));

    expect(assembly.obsolete).toEqual([old.pack.textures.baseColor]);
    expect(await verifyFiles(at('tree'), assembly.manifest)).toEqual([]);
  });

  it('gives the same tree when the same pack is assembled again on top of its own result', async () => {
    const built = await build(at('out'));
    const first = await assemble(built, at('out'), at('first'), null);
    const second = await assemble(built, at('out'), at('second'), at('first'));
    expect(second.obsolete).toEqual([]);
    expect(second.manifest).toEqual(first.manifest);
    expect(await snapshot(at('second'))).toEqual(await snapshot(at('first')));
  });
});

describe('promoteTree', () => {
  it('creates the runtime folder on a first promotion and leaves it identical to the checked tree', async () => {
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), null);

    await promoteTree(at('tree'), at('public', 'assets'), assembly);

    const runtime = await snapshot(at('public', 'assets'));
    expect(Object.keys(runtime)).toHaveLength(7);
    expect(runtime).toEqual(await snapshot(at('tree')));
    expect(await readManifest(at('public', 'assets'))).toEqual(assembly.manifest);
  });

  it('adds the new pack to what the runtime folder holds and removes what the new version no longer uses', async () => {
    const old = await commitTo(at('runtime'), 'characters/test.gltf', {
      baseColor: { salt: 99 },
      normal: { salt: 98 },
    });
    const other = await commitTo(at('runtime'), 'characters/other.gltf', {}, old.manifest);
    const before = await snapshot(at('runtime'));
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));

    await promoteTree(at('tree'), at('runtime'), assembly);

    const runtime = await snapshot(at('runtime'));
    expect(runtime).toEqual(await snapshot(at('tree')));
    expect(Object.keys(runtime)).toEqual(namesOf(built.pack, other.pack));
    for (const file of [old.pack.textures.baseColor, old.pack.textures.normal]) {
      expect(Object.keys(before)).toContain(file);
      expect(Object.keys(runtime)).not.toContain(file);
    }
    expect(runtime['characters/other.gltf']).toBe(before['characters/other.gltf']);
    expect(await verifyFiles(at('runtime'), assembly.manifest)).toEqual([]);
  });

  it('stops without writing the manifest when a file it has to copy is missing from the tree', async () => {
    const old = await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const manifestBefore = await readFile(at('runtime', 'manifest.json'), 'utf8');
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    const files = Object.keys(assembly.described.files);
    const last = files[files.length - 1];
    expect(last).toMatch(/^tex\/[0-9a-f]{16}\.ktx2$/);
    await rm(at('tree', last ?? ''));

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    expect(await readFile(at('runtime', 'manifest.json'), 'utf8')).toBe(manifestBefore);
    expect(await verifyFiles(at('runtime'), old.manifest)).toContain(
      'characters/test.gltf does not match its manifest hash',
    );
  });

  it('writes the manifest only after it has copied the files and removed the obsolete ones', async () => {
    const old = await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    const tree = await snapshot(at('tree'));
    await rm(at('runtime', 'manifest.json'));
    await mkdir(at('runtime', 'manifest.json'));

    await expect(promoteTree(at('tree'), at('runtime'), assembly)).rejects.toMatchObject({
      code: 'EISDIR',
    });

    const runtime = await snapshot(at('runtime'));
    for (const file of Object.keys(assembly.described.files))
      expect(runtime[file]).toBe(tree[file]);
    expect(Object.keys(runtime)).not.toContain(old.pack.textures.baseColor);
  });

  it('is not stopped by an obsolete file that is already gone from the runtime folder', async () => {
    const old = await commitTo(at('runtime'), 'characters/test.gltf', { baseColor: { salt: 99 } });
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    await rm(at('runtime', old.pack.textures.baseColor));

    await promoteTree(at('tree'), at('runtime'), assembly);

    expect(await snapshot(at('runtime'))).toEqual(await snapshot(at('tree')));
  });
});

describe('assemble, check, promote, check', () => {
  it('leaves a runtime folder that passes the checker the assembled tree passed', async () => {
    await commitTo(at('runtime'), 'characters/other.gltf');
    const built = await build(at('out'));
    const assembly = await assemble(built, at('out'), at('tree'), at('runtime'));
    expect((await checkRuntimeAssets(at('tree'), checksFor)).findings).toEqual([]);

    await promoteTree(at('tree'), at('runtime'), assembly);

    expect((await checkRuntimeAssets(at('runtime'), checksFor)).findings).toEqual([]);
    const promoted = await readManifest(at('runtime'));
    expect(Object.keys(promoted.packs)).toEqual(['characters/other.gltf', 'characters/test.gltf']);
  });
});
