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
  config: Pick<ServerConfig, 'inactiveTtlMs' | 'maxAwake' | 'allowedOrigins'> &
    Partial<Pick<ServerConfig, 'idleSleepMs' | 'graceMs'>>;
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
    config: {
      maxAwake: config.maxAwake,
      // Only what was given: an undefined would override the room's default.
      ...(config.idleSleepMs === undefined ? {} : { idleSleepMs: config.idleSleepMs }),
      ...(config.graceMs === undefined ? {} : { graceMs: config.graceMs }),
    },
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
    let first: unknown;
    let failed = false;
    const attempt = async (step: () => unknown): Promise<void> => {
      try {
        await step();
      } catch (error) {
        if (!failed) {
          failed = true;
          first = error;
        }
      }
    };
    // Whatever fails, every later step still runs and the first error is the one reported.
    await attempt(() => purge.stop());
    await attempt(() => net.stop());
    await attempt(() => room.shutdown());
    await attempt(() => net.closeAll());
    await attempt(() => server.closeAllConnections());
    await attempt(() => new Promise<void>((resolve) => server.close(() => resolve())));
    await attempt(() => store.close());
    if (failed) throw first;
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
