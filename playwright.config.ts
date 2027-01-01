import { defineConfig } from '@playwright/test';
import { mkdirSync } from 'node:fs';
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

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.spec.ts',
  globalTeardown: './tests/e2e/global-teardown.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: `http://127.0.0.1:${webPort}`,
    // Software WebGL, so browser tests render the same on CI and on a laptop.
    launchOptions: {
      args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    },
    trace: { mode: 'retain-on-failure', screenshots: false },
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      command: 'npm run dev',
      url: `http://127.0.0.1:${webPort}`,
      env: serverEnv,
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
