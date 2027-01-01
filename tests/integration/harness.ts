import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  archetypePreset,
  encodeAppearance,
  loadCatalog,
  type Appearance,
} from '@stansworld/characters';
import { createApp, type AppDeps } from '../../apps/server/src/app';
import { TestClock } from '../../apps/server/src/clock';
import { INACTIVE_TTL_MS } from '../../apps/server/src/expiry';
import { openStore, type Store } from '../../apps/server/src/store';
import { makeTempDir, type TempDir } from '../../apps/server/src/testing';

export const ORIGIN = 'http://127.0.0.1:5400';
export const catalog = loadCatalog();

export function lookOf(n: number, body: 'male' | 'female' = 'male'): Appearance {
  const appearance = archetypePreset(catalog, 1, body);
  return { ...appearance, hairColour: catalog.hairColours[n % catalog.hairColours.length].id };
}
export const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
export const lookCode = (n: number, body: 'male' | 'female' = 'male'): string =>
  b64(encodeAppearance(lookOf(n, body)));

export interface Harness {
  clock: TestClock;
  store: Store;
  tmp: TempDir;
  dbPath: string;
  url(path: string): string;
  close(): Promise<void>;
  // Stops the server and store and starts new ones on the same database file.
  restart(): Promise<void>;
}

export async function startHarness(
  overrides: Partial<AppDeps> = {},
  ttlMs = INACTIVE_TTL_MS,
): Promise<Harness> {
  const tmp = makeTempDir('it-');
  const clock = new TestClock();
  const dbPath = tmp.file('stansworld.sqlite');
  let server: Server;
  const harness: Harness = {
    clock,
    tmp,
    dbPath,
    store: undefined as unknown as Store,
    url: (path) => `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
      harness.store.close();
      tmp.remove();
    },
    async restart() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
      harness.store.close();
      await boot();
    },
  };
  async function boot() {
    harness.store = openStore(dbPath, { clock, ttlMs, log: () => {} });
    server = createApp({
      store: harness.store,
      clock,
      catalog,
      worldInfo: () => ({ seed: 1234, worldHash: 0xabcd }),
      allowedOrigins: [ORIGIN],
      ttlMs,
      log: () => {},
      ...overrides,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  }
  await boot();
  return harness;
}

// A browser-like client: one cookie jar, and an Origin header unless told otherwise.
// Parsed JSON bodies are inspected loosely by the tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export class Client {
  cookie = '';
  constructor(private readonly h: Harness) {}

  async send(
    method: string,
    path: string,
    options: {
      body?: unknown;
      raw?: Uint8Array;
      type?: string;
      origin?: string | null;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{ status: number; headers: Headers; json: Json; bytes: Uint8Array }> {
    const headers: Record<string, string> = { ...options.headers };
    if (this.cookie) headers.cookie = this.cookie;
    if (options.origin !== null) headers.origin = options.origin ?? ORIGIN;
    let body: BodyInit | undefined;
    if (options.raw) {
      headers['content-type'] = options.type ?? 'image/webp';
      body = options.raw as BodyInit;
    } else if (options.body !== undefined) {
      headers['content-type'] = options.type ?? 'application/json';
      body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    }
    const res = await fetch(this.h.url(path), { method, headers, body });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    const bytes = new Uint8Array(await res.arrayBuffer());
    let json: Json;
    if ((res.headers.get('content-type') ?? '').includes('json')) {
      json = JSON.parse(new TextDecoder().decode(bytes));
    }
    return { status: res.status, headers: res.headers, json, bytes };
  }

  me() {
    return this.send('GET', '/api/me');
  }
  create(name: string, appearance: string) {
    return this.send('POST', '/api/characters', { body: { name, appearance } });
  }
}

export function playerIdOf(client: Client): Uint8Array {
  const token = client.cookie.split('=')[1];
  return Uint8Array.from(createHash('sha256').update(Buffer.from(token, 'base64url')).digest());
}

// Every stored row of a client's characters, for "nothing changed" assertions.
export function snapshot(h: Harness, client: Client): string {
  return JSON.stringify(h.store.listCharacters(playerIdOf(client)));
}

export async function withCharacter(client: Client, name = 'Ada', look = lookCode(0)) {
  if (!client.cookie) await client.me();
  const res = await client.create(name, look);
  if (res.status !== 201)
    throw new Error(`create failed: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json as { id: number; revision: number; lastActiveAt: number };
}
