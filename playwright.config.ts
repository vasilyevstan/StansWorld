import { defineConfig } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { e2eDataDir } from './tests/e2e/owned-dir';
import { TEST_TIMERS } from './tests/e2e/timers';

// Dedicated ports so the suite never talks to (or reuses) a dev server you left running.
const serverPort = 3401;
const webPort = 5401;
const previewPort = 5402;

// A fresh database per run, `<repo>/data/e2e-<pid>-<ms>` in the git-ignored `data/`; the config is
// read again by every worker, so the first read fixes the path for the rest, and the global
// teardown removes it. An inherited SW_E2E_DATA of any other shape is refused, never removed.
const repoRoot = fileURLToPath(new URL('.', import.meta.url));
const dataDir = e2eDataDir(process.env.SW_E2E_DATA, repoRoot, process.pid, Date.now());
mkdirSync(dataDir, { recursive: true });
process.env.SW_E2E_DATA = dataDir;

const serverEnv = {
  PORT: String(serverPort),
  WEB_PORT: String(webPort),
  DATA_DIR: dataDir,
  NODE_ENV: 'test',
  // Two players fit; the third gets "World is full".
  MAX_AWAKE: '2',
  IDLE_SLEEP_MS: String(TEST_TIMERS.idleSleepMs),
  GRACE_MS: String(TEST_TIMERS.graceMs),
  // The production preview below is another origin the server must accept.
  PUBLIC_APP_URL: `http://127.0.0.1:${previewPort}`,
  VITE_STANSWORLD_TEST_TIMERS: JSON.stringify(TEST_TIMERS.client),
};

// The character runtime's spec has a server and a database of its own (inside the suite's data
// directory, so the teardown removes it): a spawn comes from the character id, and the characters
// it makes must not move the ids, nor leave sleepers and props, in front of world.spec.ts.
const charactersServerPort = 3402;
const charactersWebPort = 5403;
const charactersDataDir = join(dataDir, 'characters');
mkdirSync(charactersDataDir, { recursive: true });
const charactersEnv = {
  ...serverEnv,
  PORT: String(charactersServerPort),
  WEB_PORT: String(charactersWebPort),
  DATA_DIR: charactersDataDir,
};

const browserUse = {
  // Software WebGL, so browser tests render the same on CI and on a laptop.
  launchOptions: {
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  },
};

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.spec.ts',
  globalTeardown: './tests/e2e/global-teardown.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    trace: { mode: 'retain-on-failure', screenshots: false },
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'app',
      testIgnore: ['**/characters.spec.ts', '**/sleepband.spec.ts'],
      use: { ...browserUse, baseURL: `http://127.0.0.1:${webPort}` },
    },
    {
      name: 'characters',
      testMatch: ['**/characters.spec.ts', '**/sleepband.spec.ts'],
      use: { ...browserUse, baseURL: `http://127.0.0.1:${charactersWebPort}` },
    },
  ],
  webServer: [
    {
      command: 'npm run dev',
      url: `http://127.0.0.1:${webPort}`,
      env: serverEnv,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      // The same as `npm run dev`; Vite is told to bypass its one-dev-server-a-project lock.
      command:
        'npx concurrently -k -n server,web "npm run dev -w @stansworld/server" "npm run dev -w @stansworld/web -- --bypass-lock"',
      url: `http://127.0.0.1:${charactersWebPort}`,
      env: charactersEnv,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      // The production build, served as built: it must carry none of the test hooks.
      command: `npm run build -w @stansworld/web && npm exec -w @stansworld/web -- vite preview --port ${previewPort}`,
      url: `http://127.0.0.1:${previewPort}`,
      env: { PORT: String(serverPort), WEB_PORT: String(webPort) },
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
