import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { diskReader, listFiles } from './files';

// The order in which a disk reports a folder is the disk's business, so a test can reverse it.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

let root = '';

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'sw-files-'));
  await mkdir(path.join(root, 'a'));
  await mkdir(path.join(root, 'b/c'), { recursive: true });
  await mkdir(path.join(root, 'real'));
  await writeFile(path.join(root, 'B.txt'), 'upper case sorts before lower case');
  await writeFile(path.join(root, 'a.txt'), 'a');
  await writeFile(path.join(root, 'a/z.bin'), new Uint8Array([1, 2, 3]));
  await writeFile(path.join(root, 'b/c/d.bin'), 'd');
  await writeFile(path.join(root, 'real/inside.bin'), 'inside');
  await symlink('real', path.join(root, 'link-to-folder'));
  await symlink('real/inside.bin', path.join(root, 'link-to-file'));
  await symlink('nowhere', path.join(root, 'dangling'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.mocked(readdir).mockReset();
});

describe('diskReader', () => {
  it('reads a file below the root', async () => {
    expect(await diskReader(root)('a/z.bin')).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('answers null for a file or a folder that is not there', async () => {
    const read = diskReader(root);
    expect(await read('missing.bin')).toBeNull();
    expect(await read('missing-folder/x.bin')).toBeNull();
  });

  it('raises every other error instead of calling the file missing', async () => {
    await expect(diskReader(root)('a')).rejects.toMatchObject({ code: 'EISDIR' });
  });
});

describe('listFiles', () => {
  const expected = {
    files: ['B.txt', 'a.txt', 'a/z.bin', 'b/c/d.bin', 'real/inside.bin'],
    odd: ['dangling', 'link-to-file', 'link-to-folder'],
  };

  it('lists every file as a posix path in code unit order, and keeps links apart without following them', async () => {
    expect(await listFiles(root)).toEqual(expected);
  });

  it('gives the same lists when the disk reports every folder in the opposite order', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(readdir).mockImplementation(((folder: string, options: object) =>
      actual
        .readdir(folder, options as { withFileTypes: true })
        .then((entries) => entries.reverse())) as never);

    expect(await listFiles(root)).toEqual(expected);
    expect(vi.mocked(readdir)).toHaveBeenCalledTimes(5);
  });

  it('answers empty lists for a folder that is not there', async () => {
    expect(await listFiles(path.join(root, 'missing'))).toEqual({ files: [], odd: [] });
  });

  it('raises every other error', async () => {
    await expect(listFiles(path.join(root, 'a.txt'))).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});
