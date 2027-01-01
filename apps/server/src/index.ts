import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '@stansworld/characters';
import { createTestWorld } from '@stansworld/world';
import { createApp } from './app';
import { systemClock } from './clock';
import { readConfig } from './config';
import { startPurgeJob } from './expiry';
import { Room } from './room';
import { openStore } from './store';

const config = readConfig();
const { host, port } = config;

const dataDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../data');
mkdirSync(dataDir, { recursive: true });
const store = openStore(resolve(dataDir, 'stansworld.sqlite'), {
  clock: systemClock,
  ttlMs: config.inactiveTtlMs,
});
const catalog = loadCatalog();
// The real island arrives with the world pack; until then the server runs on the test world A.
const fixture = createTestWorld('a');
const room = new Room({
  store,
  clock: systemClock,
  catalog,
  world: fixture,
  capsule: fixture.capsule,
  ttlMs: config.inactiveTtlMs,
  config: { maxAwake: config.maxAwake },
});
const purge = startPurgeJob({
  target: store,
  clock: systemClock,
  ttlMs: config.inactiveTtlMs,
  onRemoved: (ids) => room.forget(ids),
});

const server = createApp({
  store,
  clock: systemClock,
  catalog,
  worldInfo: () => ({ seed: store.worldSeed, worldHash: room.worldHash }),
  spawn: room.spawnFor,
  allowedOrigins: config.allowedOrigins,
  ttlMs: config.inactiveTtlMs,
});

server.listen(port, host, () => {
  console.log(`stansworld server listening on http://${host}:${port}`);
});

function shutdown(signal: string): void {
  console.log(`${signal}: shutting down`);
  purge.stop();
  room.shutdown();
  server.close(() => {
    store.close();
    process.exit(0);
  });
  server.closeAllConnections();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
