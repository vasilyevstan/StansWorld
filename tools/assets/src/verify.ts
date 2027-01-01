import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { listFiles } from './files';
import { type Manifest, serialiseManifest } from './manifest';

/** G7: two builds of the same sources must write the same files. */
export function compareBuilds(first: Manifest, second: Manifest): string[] {
  if (serialiseManifest(first) === serialiseManifest(second)) return [];
  const findings: string[] = [];
  const names = new Set([...Object.keys(first.files), ...Object.keys(second.files)]);
  for (const file of [...names].sort()) {
    const a = Object.hasOwn(first.files, file) ? first.files[file] : undefined;
    const b = Object.hasOwn(second.files, file) ? second.files[file] : undefined;
    if (!a) findings.push(`${file} exists only in the second build`);
    else if (!b) findings.push(`${file} exists only in the first build`);
    else if (a.sha256 !== b.sha256)
      findings.push(`${file} differs between two builds of the same sources`);
  }
  if (findings.length === 0)
    findings.push('the two builds wrote the same files but different records');
  return findings;
}

export interface Mutation {
  name: string;
  apply: (tree: string) => Promise<void>;
}

async function firstFile(tree: string, match: (file: string) => boolean): Promise<string> {
  const file = (await listFiles(tree)).files.find(match);
  if (!file) throw new Error('the tree has no file for this mutation');
  return file;
}

/** Ways a runtime folder can go wrong after a build; the checker must notice every one. */
export const MUTATIONS: Mutation[] = [
  {
    name: 'a flipped byte in a buffer',
    apply: async (tree) => {
      const file = path.join(tree, await firstFile(tree, (name) => name.endsWith('.bin')));
      const bytes = await readFile(file);
      bytes[0] ^= 0xff;
      await writeFile(file, bytes);
    },
  },
  {
    name: 'a missing texture',
    apply: async (tree) => {
      await rm(path.join(tree, await firstFile(tree, (name) => name.endsWith('.ktx2'))));
    },
  },
  {
    name: 'a stray file',
    apply: (tree) => writeFile(path.join(tree, 'stray.txt'), 'not in the manifest'),
  },
  {
    name: 'a link to a buffer',
    apply: async (tree) => {
      const file = await firstFile(tree, (name) => name.endsWith('.bin'));
      await symlink(path.join(tree, file), path.join(tree, 'alias.bin'));
    },
  },
];

/**
 * Damage a copy of a good tree once per mutation and run the checker on it. Returns one finding
 * for every mutation the checker let through, so a checker that silently passes everything fails.
 */
export async function undetectedMutations(
  tree: string,
  workDir: string,
  check: (root: string) => Promise<string[]>,
  mutations: Mutation[] = MUTATIONS,
): Promise<string[]> {
  const missed: string[] = [];
  const copy = await mkdtemp(path.join(workDir, 'mutation-'));
  try {
    for (const mutation of mutations) {
      await rm(copy, { recursive: true, force: true });
      await cp(tree, copy, { recursive: true });
      await mutation.apply(copy);
      if ((await check(copy)).length === 0)
        missed.push(`the checker did not notice ${mutation.name}`);
    }
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
  return missed;
}
