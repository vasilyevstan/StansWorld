import type { Server } from 'node:http';
import { loadCatalog, type Catalog } from '@stansworld/characters';
import { createTestWorld, type WorldFiles, type Point } from '@stansworld/world';
import { createApp } from './app';
import type { Clock } from './clock';
import type { ServerConfig } from './config';
import { startPurgeJob, type Scheduler } from './expiry';
import { attachNet, type Net } from './net';
import { createLimiters, type Limiters } from './rateLimit';
import { Room } from './room';
import { openStore, type Store } from './store';

export interface ComposeOptions {
  config: Pick<ServerConfig, 'inactiveTtlMs' | 'maxAwake' | 'allowedOrigins'>;
  clock: Clock;
  dbPath: string;
  catalog?: Catalog;
  // The real island arrives with the world pack; until then the server runs on the test world A,
  // spawning characters around its landing capsule.
  world?: WorldFiles & { capsule: Point };
  purgeScheduler?: Scheduler;
  // Drives the 10 Hz tick and the silence rule; tests pass a manual one.
  netScheduler?: Scheduler;
  log?: (message: string) => void;
}

export interface Composed {
  server: Server;
  store: Store;
  room: Room;
  net: Net;
  limiters: Limiters;
  // Stops the purge, saves and puts every awake character to sleep (BYE(restart)), closes the store
  // once the HTTP server has closed.
  stop(): Promise<void>;
}

// The one place the server's parts are wired together. The HTTP API and the room draw on the same
// Limiters instance, so an edit over HTTP and an edit over the socket share one budget per player.
export function compose(options: ComposeOptions): Composed {
  const { config, clock, dbPath, log } = options;
  const store = openStore(dbPath, { clock, ttlMs: config.inactiveTtlMs, log });
  const catalog = options.catalog ?? loadCatalog();
  const world = options.world ?? createTestWorld('a');
  const limiters = createLimiters();
  const room = new Room({
    store,
    clock,
    catalog,
    world,
    capsule: world.capsule,
    ttlMs: config.inactiveTtlMs,
    config: { maxAwake: config.maxAwake },
    limiters,
    log,
  });
  const purge = startPurgeJob({
    target: store,
    clock,
    ttlMs: config.inactiveTtlMs,
    scheduler: options.purgeScheduler,
    log,
    onRemoved: (ids) => room.forget(ids),
  });
  const server = createApp({
    store,
    clock,
    catalog,
    worldInfo: () => ({ seed: store.worldSeed, worldHash: room.worldHash }),
    spawn: room.spawnFor,
    allowedOrigins: config.allowedOrigins,
    ttlMs: config.inactiveTtlMs,
    limiters,
    onCharacterChanged: (id) => room.refreshSleeper(id),
    log,
  });
  const net = attachNet({
    server,
    room,
    store,
    clock,
    allowedOrigins: config.allowedOrigins,
    scheduler: options.netScheduler,
    log,
  });
  // Stop order: admissions and timers, then the room (BYE(restart), sleepers saved), then the
  // sockets, then the HTTP server, and the store last. A second call returns the first one's result.
  let stopping: Promise<void> | undefined;
  const shutdown = async (): Promise<void> => {
    purge.stop();
    net.stop();
    try {
      room.shutdown();
    } finally {
      // Whatever happened to the save, the sockets, the HTTP server and the store are released.
      try {
        await net.closeAll();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      } finally {
        store.close();
      }
    }
  };
  return {
    server,
    store,
    room,
    net,
    limiters,
    stop: () => (stopping ??= shutdown()),
  };
}
