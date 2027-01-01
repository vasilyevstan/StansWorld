import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ByeReason,
  decodeServerFrame,
  dequantise,
  encodeClientFrame,
  quantise,
  type ClientMessage,
  type ServerMessage,
} from '@stansworld/protocol';
import { makeTempDir, type TempDir } from '../../apps/server/src/testing';
import { Client, ORIGIN, withCharacter, type Harness } from './harness';
import { rawUpgrade } from './ws-harness';

// The real entry point as a child process, on a real clock, with its own data directory.

const entry = resolve(__dirname, '../../apps/server/src/index.ts');

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });
}

interface Child {
  proc: ChildProcess;
  port: number;
  http: Harness;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const running: ChildProcess[] = [];
let tmp: TempDir | undefined;
afterEach(() => {
  for (const proc of running.splice(0)) proc.kill('SIGKILL');
  tmp?.remove();
  tmp = undefined;
});

async function start(dataDir: string): Promise<Child> {
  const port = await freePort();
  const proc = spawn(process.execPath, ['--import', 'tsx', entry], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      WEB_PORT: '5400',
      DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.push(proc);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
    proc.once('exit', (code, signal) => done({ code, signal })),
  );
  const http = { url: (path: string) => `http://127.0.0.1:${port}${path}` } as Harness;
  const limit = Date.now() + 60_000;
  for (;;) {
    if (Date.now() > limit) throw new Error('the server never became healthy');
    try {
      if ((await fetch(http.url('/api/health'))).ok) break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return { proc, port, http, exited };
}

class Live {
  readonly messages: ServerMessage[] = [];
  closed = false;
  constructor(readonly ws: WebSocket) {
    ws.on('message', (data: Buffer) =>
      this.messages.push(...decodeServerFrame(new Uint8Array(data))),
    );
    ws.on('close', () => (this.closed = true));
    ws.on('error', () => undefined);
  }
  send(...m: ClientMessage[]) {
    this.ws.send(encodeClientFrame(m));
  }
}

async function until(done: () => boolean | Promise<boolean>, what: string, ms = 30_000) {
  const limit = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function open(child: Child, client: Client): Promise<Live> {
  const ws = new WebSocket(`ws://127.0.0.1:${child.port}/ws`, {
    headers: { origin: ORIGIN, cookie: client.cookie },
  });
  const live = new Live(ws);
  await new Promise<void>((done, fail) => {
    ws.once('open', () => done());
    ws.once('error', fail);
  });
  return live;
}

const welcomeOf = (live: Live) =>
  live.messages.find((m) => m.type === 'WELCOME') as Extract<ServerMessage, { type: 'WELCOME' }>;

async function walk(child: Child, client: Client, id: number): Promise<Live> {
  const live = await open(child, client);
  live.send({ type: 'HELLO', version: 1, characterId: id });
  await until(() => live.messages.some((m) => m.type === 'WELCOME'), 'WELCOME');
  const welcome = welcomeOf(live);
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  live.send({
    type: 'MOVE',
    x: quantise(dequantise(welcome.spawnX) + 1),
    z: welcome.spawnZ,
    heading: 0,
    state: 1,
  });
  return live;
}

const roster = async (child: Child, client: Client) =>
  (await client.send('GET', '/api/me')).json.characters as {
    id: number;
    state: string;
    x: number;
    z: number;
  }[];

describe('the server process', () => {
  it('SIGTERM: says BYE(restart), exits 0, and a restart finds the character asleep where it stood', async () => {
    tmp = makeTempDir('proc-');
    const first = await start(tmp.dir);
    const client = new Client(first.http);
    const { id } = await (async () => {
      await client.send('GET', '/api/me');
      return withCharacter(client, 'Ada');
    })();
    const live = await walk(first, client, id);
    const moved = welcomeOf(live);
    await until(
      async () => live.messages.length > 0 && (await roster(first, client))[0].state === 'awake',
      'the character to be awake',
    );
    first.proc.kill('SIGTERM');
    const end = await first.exited;
    expect(end).toEqual({ code: 0, signal: null });
    expect(live.messages.at(-1)).toEqual({ type: 'BYE', reason: ByeReason.restart });
    await until(() => live.closed, 'the socket to close');

    const second = await start(tmp.dir);
    const again = new Client(second.http);
    again.cookie = client.cookie;
    const [row] = await roster(second, again);
    expect(row.id).toBe(id);
    expect(row.state).toBe('asleep');
    expect(row.x).toBeGreaterThan(dequantise(moved.spawnX));
    expect(quantise(row.z)).toBe(moved.spawnZ);
  }, 120_000);

  it('a hostile upgrade target is answered 400 and the process keeps running', async () => {
    tmp = makeTempDir('proc-');
    const child = await start(tmp.dir);
    const client = new Client(child.http);
    await client.me();
    const status = await rawUpgrade(child.port, '//', {
      Origin: ORIGIN,
      Cookie: client.cookie,
    });
    expect(status).toBe('HTTP/1.1 400 Bad Request');
    expect(child.proc.exitCode).toBeNull();
    expect((await fetch(child.http.url('/api/health'))).ok).toBe(true);
  }, 60_000);

  it('SIGINT exits 0 as well', async () => {
    tmp = makeTempDir('proc-');
    const child = await start(tmp.dir);
    child.proc.kill('SIGINT');
    expect(await child.exited).toEqual({ code: 0, signal: null });
  }, 60_000);

  it('SIGKILL: a restart finds the character asleep at its last checkpointed position', async () => {
    tmp = makeTempDir('proc-');
    const first = await start(tmp.dir);
    const client = new Client(first.http);
    await client.send('GET', '/api/me');
    const { id } = await withCharacter(client, 'Ada');
    const live = await walk(first, client, id);
    const welcome = welcomeOf(live);
    // The checkpoint runs every 5 s of real time: wait for it to have written the new position.
    await until(
      async () => (await roster(first, client))[0].x > dequantise(welcome.spawnX),
      'the checkpoint',
      40_000,
    );
    const saved = (await roster(first, client))[0];
    first.proc.kill('SIGKILL');
    expect((await first.exited).signal).toBe('SIGKILL');

    const second = await start(tmp.dir);
    const again = new Client(second.http);
    again.cookie = client.cookie;
    const [row] = await roster(second, again);
    expect(row.state).toBe('asleep');
    expect(row.x).toBe(saved.x);
    expect(row.z).toBe(saved.z);
  }, 120_000);
});
