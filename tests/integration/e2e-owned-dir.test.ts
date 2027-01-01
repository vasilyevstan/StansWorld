import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { e2eDataDir, ownedE2eDir, removeOwnedE2eDir } from '../e2e/owned-dir';

// The browser suite's data directory: the teardown removes only what the suite itself allocated,
// `<repo>/data/e2e-<pid>-<ms>`, and never a path an inherited SW_E2E_DATA points to.

let base: string;
let root: string;
beforeEach(() => {
  // A stand-in for the repository, inside the git-ignored data/ of this one.
  mkdirSync(join(process.cwd(), 'data'), { recursive: true });
  base = mkdtempSync(join(process.cwd(), 'data', 'owned-dir-test-'));
  root = realpathSync(base);
  mkdirSync(join(root, 'data'));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const warnings = () => {
  const lines: string[] = [];
  return { lines, warn: (line: string) => void lines.push(line) };
};

describe('ownedE2eDir', () => {
  it('returns the resolved path of a real e2e-<pid>-<ms> directory directly inside data/', () => {
    const dir = join(root, 'data', 'e2e-4242-1700000000000');
    mkdirSync(dir);
    expect(ownedE2eDir(dir, root)).toBe(dir);
  });

  it('refuses a directory outside data/', () => {
    const outside = join(root, 'sentinel');
    mkdirSync(outside);
    expect(ownedE2eDir(outside, root)).toBeNull();
    const look = join(root, 'e2e-1-2');
    mkdirSync(look);
    expect(ownedE2eDir(look, root)).toBeNull();
    const deeper = join(root, 'data', 'x', 'e2e-1-2');
    mkdirSync(deeper, { recursive: true });
    expect(ownedE2eDir(deeper, root)).toBeNull();
  });

  it('refuses another name inside data/, a missing path, a file and an empty value', () => {
    for (const name of ['keep', 'e2e-', 'e2e-1', 'e2e-1-2-3', 'e2e-a-2', 'xe2e-1-2', 'e2e-1-2x']) {
      const dir = join(root, 'data', name);
      mkdirSync(dir);
      expect(ownedE2eDir(dir, root), name).toBeNull();
    }
    expect(ownedE2eDir(join(root, 'data', 'e2e-9-9'), root)).toBeNull();
    const file = join(root, 'data', 'e2e-5-5');
    writeFileSync(file, 'x');
    expect(ownedE2eDir(file, root)).toBeNull();
    expect(ownedE2eDir('', root)).toBeNull();
  });

  it('refuses a link, even one with the right name', () => {
    const target = join(root, 'target');
    mkdirSync(target);
    const link = join(root, 'data', 'e2e-1-2');
    symlinkSync(target, link);
    expect(ownedE2eDir(link, root)).toBeNull();
  });
});

describe('removeOwnedE2eDir (the global teardown)', () => {
  it('removes a genuine e2e-<pid>-<ms> directory with its content', () => {
    const dir = join(root, 'data', 'e2e-7-8');
    mkdirSync(dir);
    writeFileSync(join(dir, 'db.sqlite'), 'x');
    const { lines, warn } = warnings();
    removeOwnedE2eDir(dir, root, warn);
    expect(existsSync(dir)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('leaves a sentinel directory outside data/ alone, with one warning line', () => {
    const sentinel = join(root, 'sentinel');
    mkdirSync(sentinel);
    writeFileSync(join(sentinel, 'keep.txt'), 'x');
    const { lines, warn } = warnings();
    removeOwnedE2eDir(sentinel, root, warn);
    expect(existsSync(join(sentinel, 'keep.txt'))).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('SW_E2E_DATA');
  });

  it('leaves a directory inside data/ with another name alone', () => {
    const other = join(root, 'data', 'precious');
    mkdirSync(other);
    writeFileSync(join(other, 'keep.txt'), 'x');
    const { lines, warn } = warnings();
    removeOwnedE2eDir(other, root, warn);
    expect(existsSync(join(other, 'keep.txt'))).toBe(true);
    expect(lines).toHaveLength(1);
  });

  it('leaves a link named e2e-1-2 and the directory it points to alone', () => {
    const target = join(root, 'target');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'x');
    const link = join(root, 'data', 'e2e-1-2');
    symlinkSync(target, link);
    const { lines, warn } = warnings();
    removeOwnedE2eDir(link, root, warn);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(join(target, 'keep.txt'))).toBe(true);
    expect(lines).toHaveLength(1);
  });

  it('does nothing, quietly, when no directory was set at all', () => {
    const { lines, warn } = warnings();
    removeOwnedE2eDir(undefined, root, warn);
    expect(lines).toEqual([]);
  });
});

describe('e2eDataDir (the config)', () => {
  it('allocates <repo>/data/e2e-<pid>-<ms> when nothing is inherited', () => {
    expect(e2eDataDir(undefined, root, 4242, 1700000000000)).toBe(
      join(root, 'data', 'e2e-4242-1700000000000'),
    );
  });

  it('keeps an inherited value that is an e2e directory of this repository (a worker re-reads the config)', () => {
    const dir = join(root, 'data', 'e2e-4242-1700000000000');
    mkdirSync(dir);
    expect(e2eDataDir(dir, root, 1, 2)).toBe(dir);
  });

  it('throws for a foreign inherited path, naming the variable and the shape', () => {
    const sentinel = join(root, 'sentinel');
    mkdirSync(sentinel);
    expect(() => e2eDataDir(sentinel, root, 1, 2)).toThrow(/SW_E2E_DATA/);
    expect(() => e2eDataDir(sentinel, root, 1, 2)).toThrow(/e2e-<pid>-<ms>/);
    expect(() => e2eDataDir(join(root, 'data', 'e2e-1-2'), root, 1, 2)).toThrow(/SW_E2E_DATA/);
  });

  it('treats an empty inherited value as unset', () => {
    expect(e2eDataDir('', root, 4242, 1700000000000)).toBe(
      join(root, 'data', 'e2e-4242-1700000000000'),
    );
  });
});

// The leaf is judged as it is removed: the same path for the check and for the removal.
describe('the path that is judged is the path that is removed', () => {
  const linkToOutside = () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'x');
    const link = join(root, 'data', 'e2e-1-2');
    symlinkSync(outside, link);
    return { outside, link };
  };

  it('refuses a link to a directory given with a trailing slash, and removes neither it nor its target', () => {
    const { outside, link } = linkToOutside();
    expect(ownedE2eDir(`${link}/`, root)).toBeNull();
    const { lines, warn } = warnings();
    removeOwnedE2eDir(`${link}/`, root, warn);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
    expect(lines).toHaveLength(1);
    expect(() => e2eDataDir(`${link}/`, root, 1, 2)).toThrow(/SW_E2E_DATA/);
  });

  it('refuses the same link given plain and through data/../data', () => {
    const { link } = linkToOutside();
    expect(ownedE2eDir(link, root)).toBeNull();
    expect(ownedE2eDir(join(root, 'data', '..', 'data', 'e2e-1-2'), root)).toBeNull();
  });

  it('accepts a real directory however the path is spelled, as the one path without a slash', () => {
    const dir = join(root, 'data', 'e2e-1-2');
    mkdirSync(dir);
    for (const spelled of [
      dir,
      `${dir}/`,
      join(root, 'data') + '//e2e-1-2',
      join(root, 'data', '..', 'data', 'e2e-1-2'),
    ]) {
      expect(ownedE2eDir(spelled, root), spelled).toBe(dir);
    }
    const { lines, warn } = warnings();
    removeOwnedE2eDir(`${dir}/`, root, warn);
    expect(existsSync(dir)).toBe(false);
    expect(lines).toEqual([]);
  });

  it('refuses a name with an empty number: e2e--, e2e-1-, e2e--2', () => {
    for (const name of ['e2e--', 'e2e-1-', 'e2e--2']) {
      const dir = join(root, 'data', name);
      mkdirSync(dir);
      expect(ownedE2eDir(dir, root), name).toBeNull();
    }
  });

  it('removes nothing, and says nothing, for an empty teardown value', () => {
    const keep = join(root, 'data', 'e2e-1-2');
    mkdirSync(keep);
    const { lines, warn } = warnings();
    removeOwnedE2eDir('', root, warn);
    expect(existsSync(keep)).toBe(true);
    expect(lines).toEqual([]);
  });

  // `<repo>/data` may itself be a link to a relocated data folder: the boundary is where it
  // resolves, so the suite's own child is owned there and removed, and nothing else is.
  it('with data/ a link to a relocated folder: the own e2e child is removed, a sibling and the link stay', () => {
    const relocated = join(root, 'relocated');
    mkdirSync(relocated);
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const data = join(repo, 'data');
    symlinkSync(relocated, data);
    const own = join(relocated, 'e2e-3-4');
    const sibling = join(relocated, 'precious');
    mkdirSync(own);
    mkdirSync(sibling);
    writeFileSync(join(sibling, 'keep.txt'), 'x');
    expect(ownedE2eDir(join(data, 'e2e-3-4'), repo)).toBe(own);
    const { lines, warn } = warnings();
    removeOwnedE2eDir(join(data, 'e2e-3-4'), repo, warn);
    expect(existsSync(own)).toBe(false);
    expect(lines).toEqual([]);
    removeOwnedE2eDir(join(data, 'precious'), repo, warn);
    expect(existsSync(join(sibling, 'keep.txt'))).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lstatSync(data).isSymbolicLink()).toBe(true);
  });
});
