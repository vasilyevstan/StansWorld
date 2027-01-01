import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { ReadFile } from './format';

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
