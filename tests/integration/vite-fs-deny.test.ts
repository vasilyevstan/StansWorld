import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { createServer, resolveConfig } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repo = resolve(import.meta.dirname, '../..');
const dataDir = resolve(repo, 'data');
const webRoot = resolve(repo, 'apps/web');
const suffix = randomBytes(6).toString('hex');
const probes = [
  resolve(dataDir, `__probe-${suffix}.sqlite`),
  resolve(dataDir, `__probe-${suffix}.sqlite-wal`),
  resolve(dataDir, `__probe-${suffix}.sqlite.bak-v1`),
];

// Harmless fixtures for rules restored from Vite's own defaults; the directory is always removed.
const probeDir = resolve(webRoot, `__probe-${suffix}`);
const restoredRules = [resolve(probeDir, 'private.key'), resolve(probeDir, '.yarnrc.yml')];
const plainFile = resolve(probeDir, 'plain.txt');

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createNetServer();
    probe.on('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });
}

type Dev = Awaited<ReturnType<typeof createServer>>;
let dev: Dev;
let base = '';

beforeAll(async () => {
  mkdirSync(dataDir, { recursive: true });
  for (const file of probes) writeFileSync(file, 'SQLite format 3\0 probe');
  mkdirSync(probeDir, { recursive: true });
  for (const file of [...restoredRules, plainFile]) writeFileSync(file, 'probe');
  const port = await freePort();
  dev = await createServer({
    configFile: resolve(webRoot, 'vite.config.ts'),
    root: webRoot,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port, strictPort: true },
  });
  await dev.listen();
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await dev?.close();
  for (const file of probes) rmSync(file, { force: true });
  rmSync(probeDir, { recursive: true, force: true });
});

const fetchFs = (file: string) => fetch(`${base}/@fs${file}`);

describe('the Vite dev server never serves the database files', () => {
  it('refuses the database, its WAL sidecar and a migration backup through /@fs/', async () => {
    for (const file of probes) {
      const res = await fetchFs(file);
      expect([file, res.status]).toEqual([file, 403]);
      expect(await res.text()).not.toContain('SQLite format');
    }
  });

  it('still serves an ordinary workspace file (false-positive control)', async () => {
    const res = await fetchFs(resolve(webRoot, 'index.html'));
    expect(res.status).toBe(200);
  });

  it('refuses the key and .yarnrc.yml rules that Vite denies by default', async () => {
    for (const file of restoredRules) {
      const res = await fetchFs(file);
      expect([file, res.status]).toEqual([file, 403]);
    }
  });

  it('serves a plain file next to them (false-positive control)', async () => {
    expect((await fetchFs(plainFile)).status).toBe(200);
  });

  it("keeps every default of the installed Vite's fs.deny (upgrade drift guard)", async () => {
    const vanilla = await resolveConfig(
      { configFile: false, root: webRoot, logLevel: 'silent' },
      'serve',
    );
    const defaults = vanilla.server.fs.deny;
    expect(defaults.length).toBeGreaterThan(0);
    const ours = dev.config.server.fs.deny;
    expect(defaults.filter((rule) => !ours.includes(rule))).toEqual([]);
  });
});
