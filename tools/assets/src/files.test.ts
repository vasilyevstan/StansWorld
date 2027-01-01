import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { diskReader, listFiles, readInside, readRegular, replaceFile } from './files';
import { MaterialsError } from './materials';
import { makePipe, runWatched } from './pipeTesting';

// The order in which a disk reports a folder is the disk's business, so a test can reverse it;
// a test can also watch or fail a rename, or count the files that are closed.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: vi.fn(actual.open),
    readdir: vi.fn(actual.readdir),
    rename: vi.fn(actual.rename),
  };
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
  vi.mocked(open).mockReset();
  vi.mocked(readdir).mockReset();
  vi.mocked(rename).mockReset();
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

  it('reads through a link to a regular file, as it always did (control)', async () => {
    expect(new TextDecoder().decode((await diskReader(root)('link-to-file'))!)).toBe('inside');
  });
});

describe('diskReader and a named pipe', () => {
  let place = '';
  beforeEach(async () => {
    place = await mkdtemp(path.join(os.tmpdir(), 'sw-pipe-'));
    await makePipe(path.join(place, 'pipe'));
    await symlink('pipe', path.join(place, 'via-link'));
    await writeFile(path.join(place, 'plain.bin'), 'plain');
  });
  afterEach(async () => {
    await rm(place, { recursive: true, force: true });
  });

  // Opening a named pipe to read it waits for a writer: a reader that does not look first waits for ever.
  it.each(['pipe', 'via-link'])(
    'refuses %s by name instead of waiting for a writer',
    async (name) => {
      const outcome = await runWatched(path.join(place, 'pipe'), () =>
        diskReader(place)(name).then(
          () => 'read it',
          (error: Error) => error.message,
        ),
      );
      expect(outcome).toEqual({ result: 'it is a named pipe, not a regular file', waited: false });
    },
    20_000,
  );

  it('reads a regular file next to it, and still answers null for one that is missing (control)', async () => {
    const read = diskReader(place);
    expect(new TextDecoder().decode((await read('plain.bin'))!)).toBe('plain');
    expect(await read('missing.bin')).toBeNull();
  });

  it('closes every file it opened, whether it read it, refused it or failed on it', async () => {
    await mkdir(path.join(place, 'folder'));
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const opened: string[] = [];
    const closed: string[] = [];
    vi.mocked(open).mockImplementation((async (target: string, ...rest: [number]) => {
      const handle = await actual.open(target, ...rest);
      const close = handle.close;
      opened.push(path.basename(target));
      handle.close = () => {
        closed.push(path.basename(target));
        return close();
      };
      return handle;
    }) as never);

    const read = diskReader(place);
    await read('plain.bin');
    await read('pipe').catch(() => undefined);
    await read('folder').catch(() => undefined);
    expect(opened).toEqual(['plain.bin', 'pipe', 'folder']);
    expect(closed).toEqual(opened);
  });
});

describe('diskReader and a device', () => {
  let place = '';
  beforeEach(async () => {
    place = await mkdtemp(path.join(os.tmpdir(), 'sw-device-'));
    await symlink('/dev/null', path.join(place, 'null-link'));
  });
  afterEach(async () => {
    await rm(place, { recursive: true, force: true });
  });

  it('refuses a link to a device by name instead of reading it as an empty file', async () => {
    const refusal = await diskReader(place)('null-link').then(
      () => 'read it',
      (error: Error) => error.message,
    );
    expect(refusal).toBe('it is a device, not a regular file');
  });
});

describe('diskReader and the file it looked at', () => {
  const opening = async (adjust: (handle: Awaited<ReturnType<typeof open>>) => void) => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(open).mockImplementation((async (target: string, ...rest: [number]) => {
      const handle = await actual.open(target, ...rest);
      adjust(handle);
      return handle;
    }) as never);
  };

  // What was looked at and what is read must be one open file: a second read by name could meet
  // something else that was put in its place in between.
  it('reads the bytes through the file it checked, not through its name again', async () => {
    await opening((handle) => {
      handle.readFile = (async () => Buffer.from([9, 9, 9])) as never;
    });
    expect(await diskReader(root)('a/z.bin')).toEqual(new Uint8Array([9, 9, 9]));
  });

  // A stat that is neither a regular file nor a folder, and is a block device only when asked to be.
  const fakeStat = (block = false) =>
    (async () => ({
      isFile: () => false,
      isDirectory: () => false,
      isFIFO: () => false,
      isCharacterDevice: () => false,
      isBlockDevice: () => block,
    })) as never;

  it('refuses a kind of file it has no word for, and still closes it', async () => {
    let closed = 0;
    await opening((handle) => {
      const close = handle.close;
      handle.stat = fakeStat();
      handle.close = () => {
        closed += 1;
        return close();
      };
    });
    await expect(diskReader(root)('a/z.bin')).rejects.toThrow(
      'it is an unusual kind of file, not a regular file',
    );
    expect(closed).toBe(1);
  });

  it('calls a block device a device, as it does a character device', async () => {
    await opening((handle) => {
      handle.stat = fakeStat(true);
    });
    await expect(diskReader(root)('a/z.bin')).rejects.toThrow('it is a device, not a regular file');
  });

  it('closes the file when looking at it fails', async () => {
    let closed = 0;
    await opening((handle) => {
      const close = handle.close;
      handle.stat = (async () => {
        throw new Error('stat failed');
      }) as never;
      handle.close = () => {
        closed += 1;
        return close();
      };
    });
    await expect(diskReader(root)('a/z.bin')).rejects.toThrow('stat failed');
    expect(closed).toBe(1);
  });

  // Whatever the read through the open file fails with is what the caller gets, even ENOENT: the
  // name is not read instead (here it still names a file) and a file that cannot be read is not
  // taken for an empty one.
  it.each(['ENOENT', 'EACCES', 'EIO'])(
    'fails with the very error the read through the open file failed with (%s), closes the file once and reads nothing by name',
    async (code) => {
      const failure = Object.assign(new Error(`${code}: the read failed`), { code });
      let closed = 0;
      await opening((handle) => {
        const close = handle.close;
        handle.readFile = (async () => {
          throw failure;
        }) as never;
        handle.close = () => {
          closed += 1;
          return close();
        };
      });
      await expect(readRegular(path.join(root, 'a/z.bin'))).rejects.toBe(failure);
      expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
      expect(closed).toBe(1);
    },
  );

  it('reports a file that cannot be closed instead of hiding it', async () => {
    const closeFailure = Object.assign(new Error('EIO: the close failed'), { code: 'EIO' });
    await opening((handle) => {
      const close = handle.close;
      handle.close = async () => {
        await close();
        throw closeFailure;
      };
    });
    await expect(diskReader(root)('a/z.bin')).rejects.toBe(closeFailure);
  });

  // The file is closed in a `finally`, so a close that fails after a read that failed is the error
  // the caller gets (and the read's is not): a failed close is never hidden.
  it('fails with the error of the close when the read through the open file and then the close fail', async () => {
    const closeFailure = Object.assign(new Error('EIO: the close failed'), { code: 'EIO' });
    await opening((handle) => {
      const close = handle.close;
      handle.readFile = (async () => {
        throw Object.assign(new Error('EACCES: the read failed'), { code: 'EACCES' });
      }) as never;
      handle.close = async () => {
        await close();
        throw closeFailure;
      };
    });
    await expect(readRegular(path.join(root, 'a/z.bin'))).rejects.toBe(closeFailure);
  });

  // The same holds wherever the look or the read went wrong first: a stat that fails, or a kind of
  // file that is refused, and then a close that fails, end with the error of the close.
  it.each<[string, (handle: Awaited<ReturnType<typeof open>>) => void]>([
    [
      'looking at it fails',
      (handle) => {
        handle.stat = (async () => {
          throw new Error('stat failed');
        }) as never;
      },
    ],
    [
      'it is refused as a kind of file',
      (handle) => {
        handle.stat = fakeStat();
      },
    ],
  ])(
    'fails with the error of the close when %s and then the close fails',
    async (_when, refuse) => {
      const closeFailure = Object.assign(new Error('EIO: the close failed'), { code: 'EIO' });
      await opening((handle) => {
        const close = handle.close;
        refuse(handle);
        handle.close = async () => {
          await close();
          throw closeFailure;
        };
      });
      await expect(diskReader(root)('a/z.bin')).rejects.toBe(closeFailure);
    },
  );

  it('does not answer before the file is closed', async () => {
    let closeStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      closeStarted = resolve;
    });
    let finishClosing: () => void = () => {};
    const mayClose = new Promise<void>((resolve) => {
      finishClosing = resolve;
    });
    await opening((handle) => {
      const close = handle.close;
      handle.close = async () => {
        closeStarted();
        await mayClose;
        await close();
      };
    });
    let answered = false;
    const reading = diskReader(root)('a/z.bin').then((bytes) => {
      answered = true;
      return bytes;
    });
    try {
      await started;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(answered).toBe(false);
    } finally {
      finishClosing();
    }
    expect(await reading).toEqual(new Uint8Array([1, 2, 3]));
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
    expect(vi.mocked(readdir)).toHaveBeenCalled();
  });

  it('answers empty lists for a folder that is not there', async () => {
    expect(await listFiles(path.join(root, 'missing'))).toEqual({ files: [], odd: [] });
  });

  it('raises every other error', async () => {
    await expect(listFiles(path.join(root, 'a.txt'))).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});

describe('readInside', () => {
  let stage = '';
  let outside = '';
  let twin = '';

  beforeAll(async () => {
    stage = await mkdtemp(path.join(os.tmpdir(), 'sw-stage-'));
    outside = await mkdtemp(path.join(os.tmpdir(), 'sw-outside-'));
    // A folder whose name starts with the root's name: a check on a bare prefix would let it through.
    twin = `${stage}-twin`;
    await mkdir(twin);
    await writeFile(path.join(twin, 'secret.png'), new Uint8Array([2, 2, 2]));
    await mkdir(path.join(stage, 'maps'));
    await writeFile(path.join(stage, 'maps/a.png'), new Uint8Array([9, 8, 7]));
    await writeFile(path.join(outside, 'secret.png'), new Uint8Array([1, 1, 1]));
    await symlink(path.join(outside, 'secret.png'), path.join(stage, 'maps/leak.png'));
    await symlink(path.join(stage, 'maps/a.png'), path.join(stage, 'maps/alias.png'));
    await symlink('nowhere', path.join(stage, 'maps/dangling.png'));
    await symlink(outside, path.join(stage, 'escape'));
    await symlink(twin, path.join(stage, 'neighbour'));
  });

  afterAll(async () => {
    await rm(stage, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(twin, { recursive: true, force: true });
  });

  it('reads a regular file below the root', async () => {
    expect(await readInside(stage, 'maps/a.png')).toEqual(new Uint8Array([9, 8, 7]));
  });

  it.each(['maps/leak.png', 'maps/alias.png', 'maps/dangling.png'])(
    'refuses %s, a link, wherever it points',
    async (file) => {
      const reading = readInside(stage, file);
      await expect(reading).rejects.toBeInstanceOf(MaterialsError);
      await expect(reading).rejects.toThrow(`path "${file}" is a link; it must be a regular file`);
    },
  );

  it.each([
    ['a folder link to an unrelated folder', 'escape/secret.png'],
    ["a folder link to a sibling whose name starts with the root's name", 'neighbour/secret.png'],
  ])('refuses a regular file reached through %s', async (_what, file) => {
    const reading = readInside(stage, file);
    await expect(reading).rejects.toBeInstanceOf(MaterialsError);
    await expect(reading).rejects.toThrow(`path "${file}" leaves the stage folder through a link`);
  });

  it('refuses a folder', async () => {
    await expect(readInside(stage, 'maps')).rejects.toThrow(
      'path "maps" is not a regular file; it must be a regular file',
    );
  });

  it.each(['../x', '/etc/hosts', 'maps/../../x'])(
    'still refuses %s by its path alone',
    async (file) => {
      const reading = readInside(stage, file);
      await expect(reading).rejects.toBeInstanceOf(MaterialsError);
      await expect(reading).rejects.toThrow(`path "${file}" leaves the stage folder`);
    },
  );

  it('passes a missing file through as ENOENT, for the caller to report', async () => {
    await expect(readInside(stage, 'maps/missing.png')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('replaceFile', () => {
  let folder = '';
  const file = () => path.join(folder, 'rig.json');

  beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), 'sw-replace-'));
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it('writes the text, whether the file is there or not, and leaves nothing next to it', async () => {
    await replaceFile(file(), 'first');
    expect(await readFile(file(), 'utf8')).toBe('first');
    await replaceFile(file(), 'second');
    expect(await readFile(file(), 'utf8')).toBe('second');
    expect(await readdir(folder)).toEqual(['rig.json']);
  });

  it('replaces the old file by a finished new one in a single rename, never writing into the old one', async () => {
    await writeFile(file(), 'old text');
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const seen: { target: string; staged: string; folder: string }[] = [];
    vi.mocked(rename).mockImplementation((async (from: string, to: string) => {
      seen.push({
        target: await readFile(to, 'utf8'),
        staged: await readFile(from, 'utf8'),
        folder: path.dirname(from),
      });
      return actual.rename(from, to);
    }) as never);

    await replaceFile(file(), 'new text');

    expect(seen).toEqual([{ target: 'old text', staged: 'new text', folder }]);
    expect(await readFile(file(), 'utf8')).toBe('new text');
  });

  it('keeps the old file as it was, and removes its own, when the rename fails', async () => {
    await writeFile(file(), 'old text');
    vi.mocked(rename).mockRejectedValue(new Error('no space'));

    await expect(replaceFile(file(), 'new text')).rejects.toThrow('no space');

    expect(await readFile(file(), 'utf8')).toBe('old text');
    expect(await readdir(folder)).toEqual(['rig.json']);
  });

  it('stages each replacement under a hidden name of its own, so two at once do not share a file', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const staged: string[] = [];
    vi.mocked(rename).mockImplementation((async (from: string, to: string) => {
      staged.push(path.basename(from));
      return actual.rename(from, to);
    }) as never);

    await Promise.all([replaceFile(file(), 'first text'), replaceFile(file(), 'second text')]);

    expect(staged).toHaveLength(2);
    expect(staged[0]).not.toBe(staged[1]);
    for (const name of staged) expect(name).toMatch(/^\.rig\.json\.[0-9a-f]{8}\.tmp$/);
    expect(['first text', 'second text']).toContain(await readFile(file(), 'utf8'));
    expect(await readdir(folder)).toEqual(['rig.json']);
  });

  it('reports a folder that is not there', async () => {
    await expect(replaceFile(path.join(folder, 'missing', 'rig.json'), 'x')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readdir(folder)).toEqual([]);
  });
});
