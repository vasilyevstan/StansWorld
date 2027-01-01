import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { diskReader, listFiles, readRegular } from './files';
import type { PackCheck } from './format';
import {
  type BuildRecord,
  MANIFEST_NAME,
  type Manifest,
  type PackResult,
  describePack,
  emptyManifest,
  mergePack,
  parseManifest,
  serialiseManifest,
  verifyFiles,
} from './manifest';
import { sha256Hex } from './maps';

export class ReleaseError extends Error {
  override name = 'ReleaseError';
}

/** A promotion stages its new generation in `<runtime>.next-<token>` and parks the old one in `<runtime>.previous-<token>`. */
const NEXT = '.next-';
const PREVIOUS = '.previous-';

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

const cannotReadManifest = (error: unknown) => `${MANIFEST_NAME} cannot be read (${reason(error)})`;

/**
 * A root as one plain spelling. `lstat` follows a link when the path ends in a separator or a dot
 * (`alias/`, `alias/.`), so a root is resolved before it is judged or used: what is checked is then
 * what is written, and a message names the path that was checked. Only the root itself is
 * normalised; the folders above it may be links.
 * A `..` is refused instead of resolved: after a link the file system reads `link/..` as the parent
 * of the folder the link points to, and the path library as the parent of the link, so the two
 * would check one folder and write another.
 */
function plain(root: string): string {
  if (root.split(path.sep).includes('..')) {
    throw new ReleaseError(
      `${root} has a ".." in it: spell the folder without it, because the file system and the ` +
        'path library read it differently after a link',
    );
  }
  return path.resolve(root);
}

/** The first few names of a list, for a message. */
const shown = (names: readonly string[]) =>
  `${names.slice(0, 5).join(', ')}${names.length > 5 ? ', ...' : ''}`;

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const notAFolder = (label: string, stat: Stats) =>
  `${label} is ${kindOf(stat)}; the runtime folder must be a real folder`;

const kindOf = (stat: Stats) => (stat.isSymbolicLink() ? 'a link' : 'not a folder');

/** The folder a build assembles into: absent or empty, so that nothing already in it can be written through. */
async function requireEmptyTree(tree: string): Promise<void> {
  const stat = await lstatOrNull(tree);
  if (!stat) return;
  if (!stat.isDirectory()) {
    throw new ReleaseError(`${tree} is ${kindOf(stat)}; the tree must be a new, empty folder`);
  }
  const present = (await readdir(tree)).sort();
  if (present.length > 0) {
    throw new ReleaseError(
      `${tree} is not empty (${shown(present)}); the tree must be a new, empty folder`,
    );
  }
}

/** The tree a promotion copies from: a real folder, not a link that would be followed. */
async function requireTree(tree: string): Promise<void> {
  const stat = await lstatOrNull(tree);
  if (!stat) throw new ReleaseError(`${tree} does not exist; there is nothing to promote`);
  if (!stat.isDirectory()) {
    throw new ReleaseError(`${tree} is ${kindOf(stat)}; the tree must be a real folder`);
  }
}

/** Whether the runtime folder exists; a link or a file in its place is refused instead of followed. */
async function requireFolder(runtime: string): Promise<boolean> {
  const stat = await lstatOrNull(runtime);
  if (!stat) return false;
  if (!stat.isDirectory()) throw new ReleaseError(notAFolder(runtime, stat));
  return true;
}

/**
 * The manifest in a runtime folder and the hash of its bytes; an empty manifest and null for a folder
 * that has none yet. A manifest that cannot be read is an error that names it and keeps the code of
 * the error (EISDIR, ...) that callers may look at.
 */
async function readLive(root: string): Promise<{ manifest: Manifest; sha256: string | null }> {
  let bytes: Uint8Array | null;
  try {
    bytes = await diskReader(root)(MANIFEST_NAME);
  } catch (error) {
    const wrapped = new ReleaseError(cannotReadManifest(error), { cause: error });
    const code = codeOf(error);
    throw code === undefined ? wrapped : Object.assign(wrapped, { code });
  }
  if (!bytes) return { manifest: emptyManifest(), sha256: null };
  return { manifest: parseManifest(new TextDecoder().decode(bytes)), sha256: sha256Hex(bytes) };
}

/** The manifest in a runtime folder; an empty one when the folder has none yet. */
export async function readManifest(root: string): Promise<Manifest> {
  return (await readLive(plain(root))).manifest;
}

/** Generations that a promotion which did not finish left next to the runtime folder, in name order. */
export async function findLeftovers(runtime: string): Promise<string[]> {
  const folder = plain(runtime);
  const name = path.basename(folder);
  let entries: string[];
  try {
    entries = await readdir(path.dirname(folder));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.startsWith(`${name}${NEXT}`) || entry.startsWith(`${name}${PREVIOUS}`))
    .sort();
}

/** What stands at and around a runtime folder, before its contents are looked at. */
export interface RuntimeFolder {
  name: string;
  /** Why nothing can be read there: a link or a file stands where the folder should be. Null otherwise. */
  blocked: string | null;
  /** A real folder is there. */
  present: boolean;
  /** `<name>.next-*`: the new generation a promotion was staging, in name order. */
  staged: string[];
  /** `<name>.previous-*`: the generation a promotion took and did not finish removing, in name order. */
  parked: string[];
}

/** Look at the runtime folder and its neighbours. Nothing inside the folder is read, and a link is not followed. */
export async function inspectRuntimeFolder(runtime: string): Promise<RuntimeFolder> {
  const folder = plain(runtime);
  const name = path.basename(folder);
  const stat = await lstatOrNull(folder);
  const leftovers = await findLeftovers(folder);
  return {
    name,
    blocked: stat && !stat.isDirectory() ? notAFolder(name, stat) : null,
    present: stat?.isDirectory() === true,
    staged: leftovers.filter((entry) => entry.startsWith(`${name}${NEXT}`)),
    parked: leftovers.filter((entry) => entry.startsWith(`${name}${PREVIOUS}`)),
  };
}

/**
 * What to do about what an unfinished promotion left around a runtime folder, once it is known
 * whether the folder holds a generation that passes every check (`valid`: at least one pack).
 * Nothing left over is called deletable before that. A staged folder (the new generation a
 * promotion was verifying) and a parked one (the folder's previous contents) can each be the only
 * good copy, and their manifests cannot say which of them is intact, so next to a link, a file, an
 * empty folder, a manifest with no pack, or a folder that fails a check, every leftover is kept.
 * With the folder missing, a lone parked generation is the one to rename back and a lone staged one
 * is to be renamed and checked; with several, only one can be the folder and which one is for the
 * operator to decide, so they are reported together, and the next run judges the folder that was
 * renamed into place.
 */
export function judgeRuntimeFolder(folder: RuntimeFolder, valid: boolean): string[] {
  const { name, blocked, present, staged, parked } = folder;
  const findings = blocked === null ? [] : [blocked];
  const leftovers = [...staged, ...parked];
  if (valid) {
    for (const entry of leftovers) {
      findings.push(`${entry} is left over from a promotion that did not finish: delete it`);
    }
  } else if (present || blocked !== null) {
    for (const entry of leftovers) {
      findings.push(
        `${entry} is left over from a promotion that did not finish, and ${name} does not pass ` +
          'the checks: keep it until it does, it may be the only good copy',
      );
    }
  } else if (leftovers.length === 1) {
    const [entry] = leftovers;
    findings.push(
      staged.length === 1
        ? `${name} is missing and ${entry} holds the generation a promotion was staging: ` +
            `rename ${entry} to ${name} and run assets:check on it`
        : `${name} is missing and ${entry} holds the generation it replaced: rename ${entry} back to ${name}`,
    );
  } else if (leftovers.length > 1) {
    findings.push(
      `${name} is missing and ${leftovers.length} generations are left next to it ` +
        `(${leftovers.join(', ')}); only one of them can be ${name}: rename the one to keep and ` +
        'run assets:check, which then says which of the others are safe to delete',
    );
  }
  return findings;
}

/**
 * Copy `file` from `from` into `to`. The file is read as `readRegular` reads it, through the open
 * file and without waiting, so a named pipe that took its place after its folder was listed is
 * refused by name instead of holding the build for ever; and it is read without following a link,
 * so a link that took its place is refused too (ELOOP) and the bytes at the end of it are never
 * copied. A `wx` copy is a new file and writes through nothing that is already there, a link
 * included; `w` replaces what is there. The file mode of the source is not carried over: a copy
 * has the mode of any new file.
 */
async function copyRegular(
  from: string,
  to: string,
  file: string,
  flag: 'w' | 'wx',
): Promise<void> {
  let bytes: Uint8Array;
  try {
    bytes = await readRegular(path.join(from, file), { followLinks: false });
  } catch (error) {
    throw new ReleaseError(`${file} cannot be copied (${reason(error)})`, { cause: error });
  }
  await mkdir(path.dirname(path.join(to, file)), { recursive: true });
  await writeFile(path.join(to, file), bytes, { flag });
}

/** Copy `files` into a folder that holds none of them, as fresh files: nothing existing is ever written through. */
async function copyFresh(from: string, to: string, files: readonly string[]): Promise<void> {
  for (const file of files) await copyRegular(from, to, file, 'wx');
}

export interface Assembly {
  manifest: Manifest;
  described: PackResult;
  /** Files an earlier version of the pack used that no pack uses now. */
  obsolete: string[];
  /** Hash of the base's manifest.json as it was read, or null when the base had none. */
  baseSha256: string | null;
  /** Every file of the base as it was read, sorted; null when there was no base folder. */
  baseFiles: string[] | null;
}

/** What a build inherits from the runtime folder. Read before anything is written, and only if it holds nothing but folders and regular files. */
async function readBase(
  base: string,
): Promise<{ manifest: Manifest; sha256: string | null; files: string[] } | null> {
  if (!(await requireFolder(base))) return null;
  const { files, odd } = await listFiles(base);
  if (odd.length > 0) {
    throw new ReleaseError(
      `${base} holds ${odd.length} entries that are not regular files (${shown(odd)}); remove them and build again`,
    );
  }
  return { ...(await readLive(base)), files };
}

/**
 * Lay out the runtime folder a promotion would leave behind in `tree`: everything already in
 * `base` plus the new pack from `out`, minus files no pack uses any more, with its manifest.
 * `base` is null for a pack that is only built and checked. A base that is a link, or holds a link
 * or any other entry that is not a regular file, is refused before anything is written, and so is
 * a `tree` that is not absent or an empty real folder.
 */
export async function assembleTree(options: {
  out: string;
  tree: string;
  base: string | null;
  gltf: string;
  pack: PackCheck;
  record: BuildRecord;
}): Promise<Assembly> {
  const { out, gltf, pack, record } = options;
  const tree = plain(options.tree);
  const base = options.base === null ? null : plain(options.base);
  const described = await describePack(out, gltf, pack, record);
  const inherited = base ? await readBase(base) : null;
  await requireEmptyTree(tree);
  const { manifest, obsolete } = mergePack(inherited?.manifest ?? emptyManifest(), described);
  if (base && inherited) await copyFresh(base, tree, inherited.files);
  for (const file of Object.keys(described.files)) await copyRegular(out, tree, file, 'w');
  for (const file of obsolete) await rm(path.join(tree, file), { force: true });
  await writeFile(path.join(tree, MANIFEST_NAME), serialiseManifest(manifest));
  return {
    manifest,
    described,
    obsolete,
    baseSha256: inherited?.sha256 ?? null,
    baseFiles: inherited?.files ?? null,
  };
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null | undefined)?.code;

const changedWhile = (detail: string) =>
  `the runtime folder changed while this build ran (${detail})`;

const changed = (detail: string) => new ReleaseError(`${changedWhile(detail)}; build again`);

/** What differs between the files a build read and the files a folder holds now, in words; null when nothing does. */
function fileChanges(read: readonly string[], now: readonly string[]): string | null {
  const had = new Set(read);
  const has = new Set(now);
  const added = now.filter((file) => !had.has(file));
  const removed = read.filter((file) => !has.has(file));
  const parts = [
    ...(added.length > 0 ? [`added ${shown(added)}`] : []),
    ...(removed.length > 0 ? [`removed ${shown(removed)}`] : []),
  ];
  return parts.length > 0 ? `its files changed: ${parts.join('; ')}` : null;
}

/**
 * Whether the generation a promotion took is what the build read: a real folder of regular files
 * with the same names and the same manifest. The answer is what is different, or null. The asset
 * files themselves are not hashed again.
 */
async function examine(taken: string, assembly: Assembly): Promise<string | null> {
  try {
    if (!(await lstat(taken)).isDirectory()) return 'it is not a real folder now';
    const { files, odd } = await listFiles(taken);
    if (odd.length > 0) return `it now holds entries that are not regular files: ${shown(odd)}`;
    const differences = fileChanges(assembly.baseFiles ?? [], files);
    if (differences) return differences;
    if (assembly.baseSha256 !== null) {
      const bytes = await diskReader(taken)(MANIFEST_NAME);
      if (bytes === null || sha256Hex(bytes) !== assembly.baseSha256) return 'its manifest changed';
    }
    return null;
  } catch (error) {
    return `it could not be read (${reason(error)})`;
  }
}

/** Move the generation a promotion took back; when that fails, `message` says where it is and how to move it back. */
async function putBack(
  previous: string,
  runtime: string,
  message: (why: string) => string,
): Promise<void> {
  try {
    await rename(previous, runtime);
  } catch (error) {
    throw new ReleaseError(message(reason(error)));
  }
}

/**
 * What is wrong with the manifest of a staged copy: it cannot be read (a named pipe or a device is
 * refused, not waited for), it is missing, or it is not the manifest the tree was checked with.
 * Empty when nothing is.
 */
async function stagedManifestProblems(next: string, manifest: Manifest): Promise<string[]> {
  let bytes: Uint8Array | null;
  try {
    bytes = await diskReader(next)(MANIFEST_NAME);
  } catch (error) {
    return [cannotReadManifest(error)];
  }
  if (bytes === null) return [`${MANIFEST_NAME} is missing`];
  // Byte for byte, as the manifest is written: a text comparison would forgive a byte order mark.
  return Buffer.from(serialiseManifest(manifest)).equals(bytes)
    ? []
    : [`${MANIFEST_NAME} is not the manifest the tree was checked with`];
}

/**
 * Replace the runtime folder by the checked tree without writing into a live file and without
 * deleting anything the build did not read. The tree is copied as fresh files into
 * `<runtime>.next-<token>` and verified against its manifest. Then the runtime folder is taken by
 * renaming it to `<runtime>.previous-<token>`, which only one promotion can do, and what was taken
 * must be exactly what the build read (the same files, the same manifest). If it is not, it is put
 * back and the promotion is refused, naming what changed. Otherwise the new folder is renamed into
 * place and the old generation removed; if that rename fails, the old generation is put back. A
 * failure before the take leaves the runtime folder as it was. The bytes of the asset files of the
 * taken generation are not hashed again, so a file rewritten in place between the build's read and
 * the take is not noticed. Both roots are resolved to plain spellings first (see `plain`), so
 * `alias/` is judged as the link it is.
 */
export async function promoteTree(
  treeRoot: string,
  runtimeRoot: string,
  assembly: Assembly,
): Promise<void> {
  const tree = plain(treeRoot);
  const runtime = plain(runtimeRoot);
  const unfinished = await findLeftovers(runtime);
  if (unfinished.length > 0) {
    throw new ReleaseError(
      `an earlier promotion did not finish (${shown(unfinished)} next to ${runtime}); ` +
        'run assets:check, then delete it or move it back, and build again',
    );
  }
  await requireTree(tree);
  const { files, odd } = await listFiles(tree);
  if (odd.length > 0) {
    throw new ReleaseError(`the tree holds entries that are not regular files (${shown(odd)})`);
  }

  const token = randomBytes(4).toString('hex');
  const next = `${runtime}${NEXT}${token}`;
  const previous = `${runtime}${PREVIOUS}${token}`;
  let taken = false;
  try {
    await copyFresh(tree, next, files);
    const problems = await verifyFiles(next, assembly.manifest);
    if (problems.length === 0) {
      problems.push(...(await stagedManifestProblems(next, assembly.manifest)));
    }
    if (problems.length > 0) {
      throw new ReleaseError(
        `the copy of the checked tree does not match its manifest: ${problems.join('; ')}`,
      );
    }

    const existed = await requireFolder(runtime);
    if (existed && assembly.baseFiles === null) {
      throw changed('it did not exist when the build started');
    }
    if (!existed && assembly.baseFiles !== null) throw changed('it was removed');
    if (existed) {
      try {
        await rename(runtime, previous);
      } catch (error) {
        if (codeOf(error) === 'ENOENT') throw changed('it was removed');
        throw error;
      }
      taken = true;
      const problem = await examine(previous, assembly);
      if (problem !== null) {
        await putBack(
          previous,
          runtime,
          (why) =>
            `${changedWhile(problem)}, and the old generation could not be put back: ` +
            `it is at ${previous} (${why}); move it back to ${runtime}`,
        );
        throw changed(problem);
      }
    }
    try {
      await rename(next, runtime);
    } catch (error) {
      if (taken) {
        await putBack(
          previous,
          runtime,
          (why) =>
            `could not move the new runtime folder into place (${reason(error)}) and could not put ` +
            `the old one back: it is at ${previous} (${why}); move it back to ${runtime}`,
        );
      } else if (codeOf(error) === 'ENOTEMPTY' || codeOf(error) === 'EEXIST') {
        throw changed('another promotion installed one first');
      }
      throw error;
    }
  } finally {
    await rm(next, { recursive: true, force: true });
  }
  if (taken) {
    try {
      await rm(previous, { recursive: true, force: true });
    } catch (error) {
      throw new ReleaseError(
        `promoted, but the replaced generation could not be removed from ${previous} (${reason(error)}); delete it by hand`,
      );
    }
  }
}
