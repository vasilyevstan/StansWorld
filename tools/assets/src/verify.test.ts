import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkRuntimeAssets } from './check';
import { diskReader, listFiles } from './files';
import { type Manifest, emptyManifest, parseManifest } from './manifest';
import { commitPack, makeCheckablePack, snapshot, testRecord, tinyChecks } from './packTesting';
import { type Mutation, MUTATIONS, compareBuilds, undetectedMutations } from './verify';

const hash = (char: string) => char.repeat(64);

/** A manifest that lists `files` (name to one hash character) and nothing else. */
const manifestOf = (files: Record<string, string>): Manifest => ({
  ...emptyManifest(),
  files: Object.fromEntries(
    Object.entries(files).map(([file, char]) => [file, { bytes: 4, sha256: hash(char) }]),
  ),
});

describe('compareBuilds (G7)', () => {
  it('finds nothing when two builds wrote the same manifest', () => {
    expect(compareBuilds(manifestOf({ 'a.bin': 'a' }), manifestOf({ 'a.bin': 'a' }))).toEqual([]);
  });

  it('does not care in which order the entries were added', () => {
    const first = manifestOf({ 'b.bin': 'b', 'a.bin': 'a' });
    const second = manifestOf({ 'a.bin': 'a', 'b.bin': 'b' });
    expect(compareBuilds(first, second)).toEqual([]);
  });

  it('names a file whose hash differs', () => {
    const first = manifestOf({ 'a.bin': 'a', 'b.bin': 'b' });
    const second = manifestOf({ 'a.bin': 'a', 'b.bin': 'c' });
    expect(compareBuilds(first, second)).toEqual([
      'b.bin differs between two builds of the same sources',
    ]);
  });

  it('names the files only one of the builds wrote, in name order', () => {
    const first = manifestOf({ 'c.bin': 'c', 'a.bin': 'a', 'm.bin': 'm' });
    const second = manifestOf({ 'z.bin': 'z', 'b.bin': 'b', 'm.bin': 'm' });
    expect(compareBuilds(first, second)).toEqual([
      'a.bin exists only in the first build',
      'b.bin exists only in the second build',
      'c.bin exists only in the first build',
      'z.bin exists only in the second build',
    ]);
  });

  it('lists several differing files in name order whatever order they were added in', () => {
    const first = manifestOf({ 'z.bin': 'a', 'a.bin': 'a', 'm.bin': 'a' });
    const second = manifestOf({ 'z.bin': 'b', 'a.bin': 'b', 'm.bin': 'b' });
    expect(compareBuilds(first, second).map((finding) => finding.split(' ')[0])).toEqual([
      'a.bin',
      'm.bin',
      'z.bin',
    ]);
  });

  it('says so when the files agree but the records do not', () => {
    const pack = (target: string) => ({ target, files: ['a.bin'], density: [] });
    const first = { ...manifestOf({ 'a.bin': 'a' }), packs: { 'a.gltf': pack('one') } };
    const second = { ...manifestOf({ 'a.bin': 'a' }), packs: { 'a.gltf': pack('two') } };
    expect(compareBuilds(first, second)).toEqual([
      'the two builds wrote the same files but different records',
    ]);
  });

  it.each(['constructor', 'toString'])(
    'does not mistake the inherited name %s for a file the other build wrote',
    (name) => {
      const some = manifestOf({ 'a.bin': 'a' });
      const withName = manifestOf({ 'a.bin': 'a', [name]: 'b' });
      expect(compareBuilds(withName, some)).toEqual([`${name} exists only in the first build`]);
      expect(compareBuilds(some, withName)).toEqual([`${name} exists only in the second build`]);
    },
  );
});

let root: string;
let work: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'sw-verify-'));
  work = await mkdtemp(path.join(os.tmpdir(), 'sw-verify-work-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

const changed = (before: Record<string, string>, after: Record<string, string>) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((file) => before[file] !== after[file])
    .sort();

async function goodTree(): Promise<Record<string, string>> {
  const pack = await makeCheckablePack(root);
  await commitPack(pack, testRecord(pack));
  return snapshot(root);
}

const mutation = (name: string): Mutation => {
  const found = MUTATIONS.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no mutation named ${name}`);
  return found;
};

describe('MUTATIONS', () => {
  it('have distinct names, so a missed one can be told apart', () => {
    const names = MUTATIONS.map((candidate) => candidate.name);
    expect(names).toEqual([
      'a flipped byte in a buffer',
      'a missing texture',
      'a stray file',
      'a link to a buffer',
    ]);
    expect(new Set(names).size).toBe(names.length);
  });

  it('flip the first byte of a buffer and nothing else', async () => {
    const before = await goodTree();
    const original = await readFile(path.join(root, 'characters/test.bin'));
    await mutation('a flipped byte in a buffer').apply(root);
    const after = await snapshot(root);
    expect(changed(before, after)).toEqual(['characters/test.bin']);
    const bytes = await readFile(path.join(root, 'characters/test.bin'));
    expect(bytes[0]).toBe(original[0] ^ 0xff);
    expect(bytes.subarray(1)).toEqual(original.subarray(1));
  });

  it('remove one texture and nothing else', async () => {
    const before = await goodTree();
    await mutation('a missing texture').apply(root);
    const after = await snapshot(root);
    const gone = Object.keys(before).filter((file) => !(file in after));
    expect(gone).toHaveLength(1);
    expect(gone[0]).toMatch(/^tex\/.+\.ktx2$/);
    expect(changed(before, after)).toEqual(gone);
  });

  it('add one file the manifest does not list and change nothing else', async () => {
    const before = await goodTree();
    await mutation('a stray file').apply(root);
    const after = await snapshot(root);
    const added = Object.keys(after).filter((file) => !(file in before));
    expect(added).toHaveLength(1);
    expect(changed(before, after)).toEqual(added);
    const manifest = parseManifest(await readFile(path.join(root, 'manifest.json'), 'utf8'));
    expect(Object.keys(manifest.files)).not.toContain(added[0]);
  });

  it('add one link that points at a buffer of the tree and change nothing else', async () => {
    const before = await goodTree();
    await mutation('a link to a buffer').apply(root);

    expect(await snapshot(root)).toEqual(before);
    expect((await listFiles(root)).odd).toEqual(['alias.bin']);
    const alias = path.join(root, 'alias.bin');
    expect((await lstat(alias)).isSymbolicLink()).toBe(true);
    expect(await readlink(alias)).toBe(path.join(root, 'characters/test.bin'));
    expect(await readFile(alias)).toEqual(await readFile(path.join(root, 'characters/test.bin')));
  });

  it.each(['a flipped byte in a buffer', 'a missing texture', 'a link to a buffer'])(
    '"%s" fails loudly when the tree has nothing to damage',
    async (name) => {
      await mkdir(path.join(root, 'empty'));
      await expect(mutation(name).apply(root)).rejects.toThrow(
        'the tree has no file for this mutation',
      );
    },
  );
});

describe('undetectedMutations', () => {
  const checksFor = async (target: string) => (target === 'tiny' ? tinyChecks : undefined);
  const realChecker = async (copy: string) => (await checkRuntimeAssets(copy, checksFor)).findings;

  /** Notices only that a listed file is gone, so it lets a changed byte, a stray file and a link through. */
  const presenceOnly = async (copy: string) => {
    const manifest = parseManifest(await readFile(path.join(copy, 'manifest.json'), 'utf8'));
    const read = diskReader(copy);
    const gone: string[] = [];
    for (const file of Object.keys(manifest.files))
      if ((await read(file)) === null) gone.push(file);
    return gone;
  };

  it('finds nothing missed when the checker is the real one, and the tree itself passes it', async () => {
    await goodTree();
    expect(await realChecker(root)).toEqual([]);
    expect(await undetectedMutations(root, work, realChecker)).toEqual([]);
  });

  it('names every mutation that a checker accepting everything lets through', async () => {
    await goodTree();
    expect(await undetectedMutations(root, work, async () => [])).toEqual([
      'the checker did not notice a flipped byte in a buffer',
      'the checker did not notice a missing texture',
      'the checker did not notice a stray file',
      'the checker did not notice a link to a buffer',
    ]);
  });

  it('names only the mutations that a weaker checker lets through', async () => {
    await goodTree();
    expect(await undetectedMutations(root, work, presenceOnly)).toEqual([
      'the checker did not notice a flipped byte in a buffer',
      'the checker did not notice a stray file',
      'the checker did not notice a link to a buffer',
    ]);
  });

  it('leaves the good tree as it was and its work folder empty', async () => {
    const before = await goodTree();
    await undetectedMutations(root, work, async () => []);
    expect(await snapshot(root)).toEqual(before);
    expect(await readdir(work)).toEqual([]);
  });

  it('damages a fresh copy for every mutation, never one that is already damaged', async () => {
    await goodTree();
    const seen: boolean[] = [];
    const mutations: Mutation[] = [
      { name: 'first', apply: (tree) => rm(path.join(tree, 'characters/test.bin')) },
      {
        name: 'second',
        apply: async (tree) => {
          seen.push((await diskReader(tree)('characters/test.bin')) !== null);
        },
      },
    ];
    await undetectedMutations(root, work, async () => ['noticed'], mutations);
    expect(seen).toEqual([true]);
  });

  it('removes its copy even when the checker throws', async () => {
    await goodTree();
    await expect(
      undetectedMutations(root, work, async () => {
        throw new Error('the checker broke');
      }),
    ).rejects.toThrow('the checker broke');
    expect(await readdir(work)).toEqual([]);
  });

  it('fails loudly, and cleans up, when a mutation has nothing to damage', async () => {
    await writeFile(path.join(root, 'only.txt'), 'x');
    await expect(undetectedMutations(root, work, async () => ['noticed'])).rejects.toThrow(
      'the tree has no file for this mutation',
    );
    expect(await readdir(work)).toEqual([]);
  });
});
