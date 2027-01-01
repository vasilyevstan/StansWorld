import { lstatSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// The browser suite's data directory is `<repo>/data/e2e-<pid>-<ms>`. Only a path of exactly that
// shape, a real directory (not a link) directly inside `<repo>/data`, counts as the suite's own;
// the teardown removes nothing else.
const NAME = /^e2e-\d+-\d+$/;

// The path when it is an owned directory, else null. The path judged is the path returned: the
// canonical one is built first and that is what lstat looks at, so a trailing slash, a double
// slash or a `..` cannot make a link look like a directory. `<repo>/data` may itself be a link to
// a relocated data folder; the boundary is where it resolves, plus the name pattern.
export function ownedE2eDir(value: string, repoRoot: string): string | null {
  if (!value || !NAME.test(basename(value))) return null;
  try {
    const parent = realpathSync(dirname(value));
    if (parent !== realpathSync(join(repoRoot, 'data'))) return null;
    const owned = join(parent, basename(value));
    return lstatSync(owned).isDirectory() ? owned : null;
  } catch {
    return null;
  }
}

// The directory this run uses. An inherited value is kept only when it is an owned directory (a
// worker re-reads the config and must see the path the first read fixed); any other is refused.
export function e2eDataDir(
  inherited: string | undefined,
  repoRoot: string,
  pid: number,
  now: number,
): string {
  if (inherited === undefined || inherited === '') {
    return join(repoRoot, 'data', `e2e-${pid}-${now}`);
  }
  const owned = ownedE2eDir(inherited, repoRoot);
  if (owned === null) {
    throw new Error(
      `SW_E2E_DATA=${inherited} is not a directory of this suite (<repo>/data/e2e-<pid>-<ms>); ` +
        'unset it',
    );
  }
  return owned;
}

export function removeOwnedE2eDir(
  value: string | undefined,
  repoRoot: string,
  warn: (line: string) => void,
): void {
  if (value === undefined || value === '') return;
  const owned = ownedE2eDir(value, repoRoot);
  if (owned === null) {
    warn(`SW_E2E_DATA=${value} is not a directory of this suite; left alone`);
    return;
  }
  rmSync(owned, { recursive: true, force: true });
}
