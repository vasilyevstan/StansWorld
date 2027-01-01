import { defineConfig } from '@playwright/test';

// Dedicated ports so the suite never talks to (or reuses) a dev server you left running.
const serverPort = 3401;
const webPort = 5401;

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.spec.ts',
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
  webServer: {
    command: 'npm run dev',
    url: `http://127.0.0.1:${webPort}`,
    env: { PORT: String(serverPort), WEB_PORT: String(webPort) },
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
