import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '@stansworld/characters';
import { createApp } from './app';
import { systemClock } from './clock';
import { readConfig } from './config';
import { startPurgeJob } from './expiry';
import { openStore } from './store';

const config = readConfig();
const { host, port } = config;

const dataDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../data');
mkdirSync(dataDir, { recursive: true });
const store = openStore(resolve(dataDir, 'stansworld.sqlite'), {
  clock: systemClock,
  ttlMs: config.inactiveTtlMs,
});
const purge = startPurgeJob({ target: store, clock: systemClock, ttlMs: config.inactiveTtlMs });

const server = createApp({
  store,
  clock: systemClock,
  catalog: loadCatalog(),
  // The world pack (and so its hash) arrives with the room work; 0 means "none yet".
  worldInfo: () => ({ seed: store.worldSeed, worldHash: 0 }),
  allowedOrigins: config.allowedOrigins,
  ttlMs: config.inactiveTtlMs,
});

server.listen(port, host, () => {
  console.log(`stansworld server listening on http://${host}:${port}`);
});

function shutdown(signal: string): void {
  console.log(`${signal}: shutting down`);
  purge.stop();
  server.close(() => {
    store.close();
    process.exit(0);
  });
  server.closeAllConnections();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
