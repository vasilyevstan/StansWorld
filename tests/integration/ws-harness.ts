import type { AddressInfo } from 'node:net';
import { connect as netConnect } from 'node:net';
import { request } from 'node:http';
import WebSocket from 'ws';
import {
  decodeServerFrame,
  encodeClientFrame,
  type ClientMessage,
  type ServerMessage,
} from '@stansworld/protocol';
import { TestClock } from '../../apps/server/src/clock';
import { compose, type Composed } from '../../apps/server/src/compose';
import type { Point, WorldFiles } from '@stansworld/world';
import { INACTIVE_TTL_MS, type Scheduler } from '../../apps/server/src/expiry';
import { makeTempDir, type TempDir } from '../../apps/server/src/testing';
import { Client, ORIGIN, withCharacter, type Harness } from './harness';

// The real composed server on an ephemeral port, driven by real `ws` clients. Time is the injected
// TestClock; the tick and the silence rule run when the test fires the net scheduler.

export class ManualScheduler implements Scheduler {
  readonly tasks: { ms: number; task: () => void; stopped: boolean }[] = [];
  every(ms: number, task: () => void) {
    const entry = { ms, task, stopped: false };
    this.tasks.push(entry);
    return {
      stop: () => {
        entry.stopped = true;
      },
    };
  }
  periods(): number[] {
    return this.tasks.filter((t) => !t.stopped).map((t) => t.ms);
  }
  fire(ms: number): void {
    const due = this.tasks.filter((t) => t.ms === ms && !t.stopped);
    if (due.length === 0) throw new Error(`nothing is scheduled every ${ms} ms`);
    for (const entry of due) entry.task();
  }
}

export interface UpgradeRefused {
  status: number;
}

export class WsClient {
  readonly frames: ServerMessage[][] = [];
  readonly messages: ServerMessage[] = [];
  closeCode: number | undefined;
  closed = false;
  errors: string[] = [];

  constructor(readonly ws: WebSocket) {
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (!isBinary) return;
      const decoded = decodeServerFrame(new Uint8Array(data));
      this.frames.push(decoded);
      this.messages.push(...decoded);
    });
    ws.on('close', (code: number) => {
      this.closed = true;
      this.closeCode = code;
    });
    ws.on('error', (error: Error) => this.errors.push(error.message));
  }

  get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }
  types(): string[] {
    return this.messages.map((m) => m.type);
  }
  send(...messages: ClientMessage[]): void {
    this.ws.send(encodeClientFrame(messages));
  }
  sendRaw(data: Uint8Array | string): void {
    this.ws.send(data);
  }
  // The underlying TCP socket of the client: pausing it is a reader that stops reading.
  get socket() {
    return (this.ws as unknown as { _socket: import('node:net').Socket })._socket;
  }
}

export function tryUpgrade(
  port: number,
  headers: Record<string, string>,
  path = '/ws',
): Promise<UpgradeRefused | 'upgraded'> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
        ...headers,
      },
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve('upgraded');
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on('error', (error) => {
      // A refused upgrade may also simply end the connection.
      if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') resolve({ status: 0 });
      else reject(error);
    });
    req.end();
  });
}

// A raw upgrade request whose target is sent as is (an HTTP client would refuse a hostile one).
// Resolves with the status line of the answer, or '(closed)' when the server sent nothing.
export function rawUpgrade(
  port: number,
  target: string,
  headers: Record<string, string> = {},
): Promise<string> {
  return new Promise((resolve) => {
    const socket = netConnect(port, '127.0.0.1');
    let got = '';
    const timer = setTimeout(() => socket.destroy(), 10_000);
    socket.on('data', (chunk) => (got += chunk));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(got.split('\r\n')[0] || '(closed)');
    });
    const lines = {
      Host: `127.0.0.1:${port}`,
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
      ...headers,
    };
    socket.write(
      `GET ${target} HTTP/1.1\r\n${Object.entries(lines)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('')}\r\n`,
    );
  });
}

export interface WsFixture {
  app: Composed;
  clock: TestClock;
  sched: ManualScheduler;
  tmp: TempDir;
  port: number;
  url(path: string): string;
  http: Harness;
  logs: string[];
  tick(): void;
  // A player with a cookie and one sleeping character per name.
  player(...names: string[]): Promise<{ client: Client; ids: number[] }>;
  connect(client: Client, headers?: Record<string, string>): Promise<WsClient>;
  // Fires ticks (and yields to the event loop) until `done()`, within a generous real-time limit.
  until(done: () => boolean, what?: string): Promise<void>;
  // Like `until`, without ticking (after the net layer has stopped).
  wait(done: () => boolean, what?: string): Promise<void>;
  stop(): Promise<void>;
}

export async function startWs(
  options: {
    maxAwake?: number;
    ttlMs?: number;
    idleSleepMs?: number;
    graceMs?: number;
    dbPath?: string;
    // The world pack the server runs on (default: the test world A).
    world?: WorldFiles & { capsule: Point };
    log?: (message: string) => void;
  } = {},
): Promise<WsFixture> {
  const tmp = makeTempDir('ws-');
  const clock = new TestClock();
  const sched = new ManualScheduler();
  const logs: string[] = [];
  const app = compose({
    config: {
      inactiveTtlMs: options.ttlMs ?? INACTIVE_TTL_MS,
      maxAwake: options.maxAwake ?? 32,
      idleSleepMs: options.idleSleepMs,
      graceMs: options.graceMs,
      allowedOrigins: [ORIGIN],
    },
    clock,
    dbPath: options.dbPath ?? tmp.file('stansworld.sqlite'),
    world: options.world,
    purgeScheduler: { every: () => ({ stop: () => undefined }) },
    netScheduler: sched,
    log: (m) => {
      logs.push(m);
      options.log?.(m);
    },
  });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = (app.server.address() as AddressInfo).port;
  const http = { url: (path: string) => `http://127.0.0.1:${port}${path}` } as Harness;
  const clients: WsClient[] = [];
  let stopped = false;
  const fx: WsFixture = {
    app,
    clock,
    sched,
    tmp,
    port,
    http,
    logs,
    url: (path) => `ws://127.0.0.1:${port}${path}`,
    tick: () => sched.fire(100),
    async player(...names) {
      const client = new Client(http);
      await client.me();
      const ids: number[] = [];
      for (const name of names) {
        ids.push((await withCharacter(client, name)).id);
        // The create throttle refills by wall time; the monotonic clock (timers) is untouched here.
        clock.set(clock.now() + 60_000);
      }
      return { client, ids };
    },
    connect(client, headers = {}) {
      return new Promise<WsClient>((resolve, reject) => {
        const ws = new WebSocket(fx.url('/ws'), {
          headers: { origin: ORIGIN, cookie: client.cookie, ...headers },
        });
        const wrapped = new WsClient(ws);
        clients.push(wrapped);
        ws.once('open', () => resolve(wrapped));
        ws.once('unexpected-response', (_req, res) =>
          reject(new Error(`upgrade refused: ${res.statusCode}`)),
        );
        ws.once('error', (error) => reject(error));
      });
    },
    async until(done, what = 'condition') {
      const limit = Date.now() + 20_000;
      while (!done()) {
        if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`);
        fx.tick();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    },
    async wait(done, what = 'condition') {
      const limit = Date.now() + 20_000;
      while (!done()) {
        if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const c of clients) c.ws.terminate();
      await app.stop();
      tmp.remove();
    },
  };
  return fx;
}
