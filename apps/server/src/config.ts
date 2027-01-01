import { HOUR_MS, INACTIVE_TTL_MS } from './expiry';
import { MAX_AWAKE_LIMIT, ROOM_DEFAULTS } from './room/config';

export interface ServerConfig {
  host: string;
  port: number;
  webPort: number;
  inactiveTtlMs: number;
  maxAwake: number;
  idleSleepMs: number;
  graceMs: number;
  allowedOrigins: string[];
}

export interface ConfigOptions {
  // Lets a test use a TTL shorter than the one-hour floor; NODE_ENV=test does the same.
  allowShortTtl?: boolean;
  // Lets IDLE_SLEEP_MS and GRACE_MS shorten the room's timers; NODE_ENV=test does the same.
  allowTestTimers?: boolean;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3400;
const DEFAULT_WEB_PORT = 5400;

export function readConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: ConfigOptions = {},
): ServerConfig {
  const host = env.HOST?.trim() || DEFAULT_HOST;
  const port = readPort('PORT', env.PORT, DEFAULT_PORT);
  const webPort = readPort('WEB_PORT', env.WEB_PORT, DEFAULT_WEB_PORT);
  const allowShort = options.allowShortTtl === true || env.NODE_ENV === 'test';
  const allowTimers = options.allowTestTimers === true || env.NODE_ENV === 'test';
  return {
    host,
    port,
    webPort,
    inactiveTtlMs: readTtl(env.INACTIVE_TTL_MS, allowShort),
    maxAwake: readMaxAwake(env.MAX_AWAKE),
    idleSleepMs: readTestTimer(
      'IDLE_SLEEP_MS',
      env.IDLE_SLEEP_MS,
      ROOM_DEFAULTS.idleSleepMs,
      allowTimers,
    ),
    graceMs: readTestTimer('GRACE_MS', env.GRACE_MS, ROOM_DEFAULTS.graceMs, allowTimers),
    allowedOrigins: readOrigins(host, port, webPort, env.PUBLIC_APP_URL),
  };
}

// Unset means the default cap; a blank, non-numeric or out-of-range value stops startup.
function readMaxAwake(value: string | undefined): number {
  if (value === undefined) return ROOM_DEFAULTS.maxAwake;
  const text = value.trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < 1 || n > MAX_AWAKE_LIMIT) {
    throw new Error(`MAX_AWAKE must be an integer from 1 to ${MAX_AWAKE_LIMIT}, got "${text}"`);
  }
  return n;
}

// A test-only shortening of a room timer: unset means the default; outside tests any value stops
// startup, and so does a blank, non-numeric, zero, unsafe or longer-than-default one.
function readTestTimer(
  name: string,
  value: string | undefined,
  defaultMs: number,
  allowed: boolean,
): number {
  if (value === undefined) return defaultMs;
  if (!allowed) {
    throw new Error(`${name} is only accepted when NODE_ENV=test; unset it to run for real`);
  }
  const text = value.trim();
  const ms = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(ms) || ms < 1 || ms > defaultMs) {
    throw new Error(
      `${name} must be a whole number of milliseconds from 1 to ${defaultMs}, got "${text}"`,
    );
  }
  return ms;
}

function readPort(name: string, value: string | undefined, fallback: number): number {
  const text = value?.trim();
  if (!text) return fallback;
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer from 1 to 65535, got "${text}"`);
  }
  return port;
}

// Unset means the 7-day default; a blank or non-numeric value is a mistake and stops startup.
function readTtl(value: string | undefined, allowShort: boolean): number {
  if (value === undefined) return INACTIVE_TTL_MS;
  const text = value.trim();
  const ms = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(ms)) {
    throw new Error(`INACTIVE_TTL_MS must be a whole number of milliseconds, got "${text}"`);
  }
  if (ms < (allowShort ? 1 : HOUR_MS)) {
    throw new Error(
      allowShort
        ? `INACTIVE_TTL_MS must be at least 1 ms, got ${ms}`
        : `INACTIVE_TTL_MS must be at least 1 hour (${HOUR_MS} ms) outside tests, got ${ms}`,
    );
  }
  return ms;
}

// Browser origins allowed to write over HTTP (and, later, to upgrade to a WebSocket).
function readOrigins(
  host: string,
  port: number,
  webPort: number,
  publicAppUrl: string | undefined,
): string[] {
  const hosts = new Set(['127.0.0.1', 'localhost']);
  if (host !== '0.0.0.0' && host !== '::') hosts.add(host.includes(':') ? `[${host}]` : host);
  const origins = new Set<string>();
  for (const name of hosts) {
    origins.add(`http://${name}:${webPort}`);
    origins.add(`http://${name}:${port}`);
  }
  const text = publicAppUrl?.trim();
  if (text) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new Error(`PUBLIC_APP_URL must be an http(s) URL, got "${text}"`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`PUBLIC_APP_URL must be an http(s) URL, got "${text}"`);
    }
    origins.add(url.origin);
  }
  return [...origins];
}
