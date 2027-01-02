import { cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkRuntimeAssets } from './check';
import { checksForTarget } from './targets';

// The committed runtime fixture (two packs that share one atlas), judged by the same function that
// `npm run assets:check` runs on the real runtime folder.
const repo = fileURLToPath(new URL('../../..', import.meta.url));
const fixtureRoot = path.join(repo, 'tests/fixtures/assets');

let copy: string;
beforeEach(async () => {
  copy = await mkdtemp(path.join(os.tmpdir(), 'sw-fixture-'));
  await cp(fixtureRoot, copy, { recursive: true });
});
afterEach(async () => {
  await rm(copy, { recursive: true, force: true });
});

const judge = (root: string) => checkRuntimeAssets(root, checksForTarget);

async function flipOneByte(file: string): Promise<void> {
  const bytes = await readFile(file);
  bytes[Math.floor(bytes.length / 2)] ^= 0x01;
  await writeFile(file, bytes);
}

describe('the committed runtime fixture', () => {
  it('passes every runtime check', async () => {
    expect((await judge(fixtureRoot)).findings).toEqual([]);
  });

  it('lists two packs that share all four atlas textures', async () => {
    const manifest = JSON.parse(await readFile(path.join(fixtureRoot, 'manifest.json'), 'utf8'));
    expect(Object.keys(manifest.packs).sort()).toEqual([
      'characters/runtime_a.gltf',
      'characters/runtime_b.gltf',
    ]);
    const textures = (pack: string) =>
      (manifest.packs[pack].files as string[]).filter((f) => f.startsWith('tex/')).sort();
    expect(textures('characters/runtime_a.gltf')).toHaveLength(4);
    expect(textures('characters/runtime_a.gltf')).toEqual(textures('characters/runtime_b.gltf'));
    expect(await readdir(path.join(fixtureRoot, 'tex'))).toHaveLength(4);
  });

  it('stays small enough to commit', async () => {
    let total = 0;
    for (const dir of ['characters', 'tex'])
      for (const name of await readdir(path.join(fixtureRoot, dir)))
        total += (await stat(path.join(fixtureRoot, dir, name))).size;
    expect(total).toBeLessThan(300 * 1024);
  });

  it('is refused when one byte of a texture changes (same function, bad input)', async () => {
    await flipOneByte(path.join(copy, 'tex', (await readdir(path.join(copy, 'tex')))[0]));
    expect((await judge(copy)).findings.length).toBeGreaterThan(0);
  });

  it('is refused when one byte of a geometry buffer changes (same function, bad input)', async () => {
    await flipOneByte(path.join(copy, 'characters', 'runtime_a.bin'));
    expect((await judge(copy)).findings.length).toBeGreaterThan(0);
  });
  it('is refused when an atlas map is also present as a copy under another name', async () => {
    const first = (await readdir(path.join(copy, 'tex')))[0];
    await cp(path.join(copy, 'tex', first), path.join(copy, 'tex', 'copy0000000000000.ktx2'));
    expect((await judge(copy)).findings.length).toBeGreaterThan(0);
  });

  it('adds no atlas bytes for the second pack: every map is listed once, in one file', async () => {
    const manifest = JSON.parse(await readFile(path.join(fixtureRoot, 'manifest.json'), 'utf8'));
    const fileSizes = new Map<string, number>();
    for (const name of await readdir(path.join(fixtureRoot, 'tex')))
      fileSizes.set(name, (await stat(path.join(fixtureRoot, 'tex', name))).size);
    const listed = (pack: string) =>
      (manifest.packs[pack].files as string[]).filter((f) => f.startsWith('tex/'));
    const a = listed('characters/runtime_a.gltf');
    const b = listed('characters/runtime_b.gltf');
    expect(new Set([...a, ...b]).size).toBe(fileSizes.size);
    expect(b.filter((f) => !a.includes(f))).toEqual([]);
  });
});

describe('what ships', () => {
  it('keeps the fixture out of the app: there is no public folder and the build copies none', async () => {
    await expect(stat(path.join(repo, 'apps/web/public'))).rejects.toThrow();
    const vite = await readFile(path.join(repo, 'apps/web/vite.config.ts'), 'utf8');
    expect(vite).not.toContain('tests/fixtures');
  });
});
