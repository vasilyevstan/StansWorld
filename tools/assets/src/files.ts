import { randomBytes } from 'node:crypto';
import { lstat, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReadFile } from './format';
import { MaterialsError, resolveInside } from './materials';

/** A reader for files below `root`; null for a file that does not exist. */
export function diskReader(root: string): ReadFile {
  return async (relative) => {
    try {
      return new Uint8Array(await readFile(path.join(root, relative)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
}

/**
 * The bytes of a file that a description names below `root`. The path may not leave `root`, neither
 * by `..` nor through a link, and the file itself must be a regular file, not a link.
 */
export async function readInside(root: string, relative: string): Promise<Uint8Array> {
  const file = resolveInside(root, relative);
  const stat = await lstat(file);
  if (!stat.isFile()) {
    const what = stat.isSymbolicLink() ? 'a link' : 'not a regular file';
    throw new MaterialsError(`path "${relative}" is ${what}; it must be a regular file`);
  }
  const [real, realRoot] = await Promise.all([realpath(file), realpath(root)]);
  if (!real.startsWith(realRoot + path.sep)) {
    throw new MaterialsError(`path "${relative}" leaves the stage folder through a link`);
  }
  return new Uint8Array(await readFile(file));
}

/**
 * Replace `file` by `text` in one step: the text goes to a fresh file next to it and is renamed over
 * it, so a reader sees the old content or the new content and a failure leaves the old file as it was.
 */
export async function replaceFile(file: string, text: string): Promise<void> {
  const name = `.${path.basename(file)}.${randomBytes(4).toString('hex')}.tmp`;
  const temporary = path.join(path.dirname(file), name);
  try {
    await writeFile(temporary, text);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Every file below `root` as a sorted list of posix paths relative to it. Anything that is not a
 * regular file or a folder (a symbolic link, a socket) is returned separately as `odd`.
 */
export async function listFiles(root: string): Promise<{ files: string[]; odd: string[] }> {
  const files: string[] = [];
  const odd: string[] = [];
  const walk = async (folder: string) => {
    for (const entry of await readdir(path.join(root, folder), { withFileTypes: true })) {
      const relative = path.posix.join(folder, entry.name);
      if (entry.isDirectory()) await walk(relative);
      else if (entry.isFile()) files.push(relative);
      else odd.push(relative);
    }
  };
  try {
    await walk('');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { files: files.sort(), odd: odd.sort() };
}
