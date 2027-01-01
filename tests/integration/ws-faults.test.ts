import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Socket } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { dequantise, quantise, type ServerMessage } from '@stansworld/protocol';
import { lookCode, ORIGIN } from './harness';
import { startWs, rawUpgrade, tryUpgrade, type WsClient, type WsFixture } from './ws-harness';

// Faults inside the net layer and its wiring: each must be contained, and the server must go on.

let fx: WsFixture;
beforeEach(async () => {
  fx = await startWs();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await fx.stop().catch(() => undefined); // the shutdown-failure test has already stopped it
});

type Of<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;
const find = <T extends ServerMessage['type']>(c: WsClient, type: T): Of<T> | undefined =>
  c.messages.find((m) => m.type === type) as Of<T> | undefined;

async function join(c: WsClient, characterId: number): Promise<Of<'WELCOME'>> {
  c.send({ type: 'HELLO', version: 1, characterId });
  await fx.until(() => find(c, 'WELCOME') !== undefined, 'WELCOME');
  return find(c, 'WELCOME')!;
}

const health = async () => (await fetch(fx.http.url('/api/health'))).status;

describe('the upgrade path contains its faults', () => {
  it('a failing player lookup before the 101 answers 500, and the server goes on serving', async () => {
    const { client, ids } = await fx.player('Ada');
    vi.spyOn(fx.app.store, 'getPlayer').mockImplementationOnce(() => {
      throw new Error('db down');
    });
    const res = await tryUpgrade(fx.port, { origin: ORIGIN, cookie: client.cookie });
    expect(res).toEqual({ status: 500 });
    expect(fx.logs.some((l) => l.includes('db down'))).toBe(true);
    expect(await health()).toBe(200);
    const c = await fx.connect(client);
    await join(c, ids[0]);
  });

  it('a failing room.connect after the 101 closes that socket, leaves no entry, and the server goes on serving', async () => {
    const { client, ids } = await fx.player('Ada');
    vi.spyOn(fx.app.room, 'connect').mockImplementationOnce(() => {
      throw new Error('room down');
    });
    const broken = await fx.connect(client);
    await fx.wait(() => broken.closed, 'the broken socket to close');
    expect(fx.app.net.inspect()).toEqual([]);
    expect(fx.logs.some((l) => l.includes('room down'))).toBe(true);
    expect(await health()).toBe(200);
    const c = await fx.connect(client);
    await join(c, ids[0]);
  });
  it('a failing room.connect leaves no entry at once, even when the close never completes', async () => {
    const { client } = await fx.player('Ada');
    vi.spyOn(fx.app.room, 'connect').mockImplementationOnce(() => {
      throw new Error('room down');
    });
    const close = vi.spyOn(WebSocket.prototype, 'close').mockImplementation(() => undefined);
    await fx.connect(client);
    await fx.wait(() => fx.logs.some((l) => l.includes('room down')), 'the failure to be logged');
    expect(close).toHaveBeenCalledWith(1011);
    expect(fx.app.net.inspect()).toEqual([]);
  });
});

describe('the upgrade backstop', () => {
  it('a throw before the 101 answers 500 and the server goes on', async () => {
    const { client, ids } = await fx.player('Ada');
    vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementationOnce(() => {
      throw new Error('handshake blew up');
    });
    expect(await tryUpgrade(fx.port, { origin: ORIGIN, cookie: client.cookie })).toEqual({
      status: 500,
    });
    expect(fx.logs.some((l) => l.includes('upgrade failed: handshake blew up'))).toBe(true);
    expect(await health()).toBe(200);
    await join(await fx.connect(client), ids[0]);
  });

  it('a throw after the 101 destroys the socket and never writes HTTP into it', async () => {
    const { client, ids } = await fx.player('Ada');
    const real = WebSocketServer.prototype.handleUpgrade;
    vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementationOnce(function (
      this: WebSocketServer,
      ...args: Parameters<typeof real>
    ) {
      real.apply(this, args);
      throw new Error('late blow up');
    });
    const end = vi.spyOn(Socket.prototype, 'end');
    const broken = await fx.connect(client);
    await fx.wait(() => broken.closed, 'the socket to be destroyed');
    // No HTTP status line may be written into the upgraded stream.
    expect(end.mock.calls.some(([chunk]) => String(chunk).startsWith('HTTP/1.1'))).toBe(false);
    expect(broken.closeCode).toBe(1006);
    expect(fx.logs.some((l) => l.includes('upgrade failed: late blow up'))).toBe(true);
    expect(await health()).toBe(200);
    await join(await fx.connect(client), ids[0]);
  });
});

describe('a farewell that cannot be written', () => {
  it('terminates the socket, leaves no entry and tells the room once', async () => {
    const { client } = await fx.player('Ada');
    const room = fx.app.room;
    const real = room.connect.bind(room);
    const told: number[] = [];
    vi.spyOn(room, 'connect').mockImplementation((...args) => {
      const session = real(...args);
      const disconnected = session.disconnected.bind(session);
      vi.spyOn(session, 'disconnected').mockImplementation(() => {
        told.push(1);
        disconnected();
      });
      return session;
    });
    const c = await fx.connect(client);
    vi.spyOn(WebSocket.prototype, 'close').mockImplementationOnce(() => {
      throw new Error('write failed');
    });
    fx.clock.advance(5_000); // the HELLO deadline: the room says BYE and closes the sink
    fx.tick();
    await fx.wait(() => c.closed, 'the socket to close');
    await fx.wait(() => fx.app.net.inspect().length === 0, 'the entry to go');
    expect(told).toHaveLength(1);
    expect(fx.logs.some((l) => l.includes('write failed'))).toBe(true);
  });
});

describe('stop always finishes its cleanup', () => {
  it('when room.shutdown throws and a later step fails too, it rejects with the first error', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    const { server, store, room, net } = fx.app;
    vi.spyOn(room, 'shutdown').mockImplementationOnce(() => {
      throw new Error('save failed');
    });
    vi.spyOn(net, 'closeAll').mockRejectedValueOnce(new Error('close failed'));
    const stopped = fx.app.stop();
    // Neither the room nor closeAll closes this socket, so the client hangs up for server.close().
    c.socket.destroy();
    try {
      await expect(stopped).rejects.toThrow('save failed');
      expect(fx.app.stop()).toBe(stopped);
      expect(() => store.getCharacter(ids[0])).toThrow();
    } finally {
      server.closeAllConnections();
      server.close();
      fx.tmp.remove();
    }
  });
  it('when net.closeAll rejects, the store is still closed', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    const { server, store, net } = fx.app;
    vi.spyOn(net, 'closeAll').mockRejectedValueOnce(new Error('close failed'));
    const stopped = fx.app.stop();
    try {
      await expect(stopped).rejects.toThrow('close failed');
      expect(() => store.getCharacter(ids[0])).toThrow();
    } finally {
      c.socket.destroy();
      server.closeAllConnections();
      server.close();
      fx.tmp.remove();
    }
  });
  it('when room.shutdown throws: sockets closed, HTTP stopped, store closed, the same rejection twice', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    const { server, store, room } = fx.app;
    vi.spyOn(room, 'shutdown').mockImplementationOnce(() => {
      throw new Error('save failed');
    });
    const stopped = fx.app.stop();
    try {
      await expect(stopped).rejects.toThrow('save failed');
      expect(fx.app.stop()).toBe(stopped);
      expect(server.listening).toBe(false);
      await fx.wait(() => c.closed, 'the socket to close');
      expect(() => store.getCharacter(ids[0])).toThrow();
    } finally {
      stopped.catch(() => undefined);
      server.closeAllConnections();
      server.close();
      fx.tmp.remove();
    }
  });
});

describe('the close fallback', () => {
  it('a client that never answers the close is still connected at 1,999 ms and cut at 2,000 ms', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    await join(c, ids[0]);
    c.socket.pause();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stopped = fx.app.stop();
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(1_999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fx.app.net.inspect()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await fx.wait(() => fx.app.net.inspect().length === 0, 'the socket to be cut');
    await stopped;
  });
});

describe('the composed checkpoint', () => {
  it('writes an accepted MOVE to the store at exactly 5,000 ms, not at 4,999', async () => {
    const { client, ids } = await fx.player('Ada');
    const c = await fx.connect(client);
    const welcome = await join(c, ids[0]);
    const before = fx.app.store.getCharacter(ids[0])!;
    fx.clock.advance(1_000);
    const x = dequantise(welcome.spawnX) + 1;
    c.send({ type: 'MOVE', x: quantise(x), z: welcome.spawnZ, heading: 0, state: 1 });
    await fx.until(
      () => fx.app.net.inspect().some((s) => s.owner === ids[0] && s.framesReceived >= 2),
      'the MOVE at the server',
    );
    fx.clock.advance(3_999);
    fx.tick();
    expect(fx.app.store.getCharacter(ids[0])!.x).toBe(before.x);
    fx.clock.advance(1);
    fx.tick();
    expect(fx.app.store.getCharacter(ids[0])!.x).toBeCloseTo(x, 1);
  });
});

describe('a failing listener or logger never turns a saved write into an error', () => {
  const writes = async (f: WsFixture) => {
    const owner = await f.player('Ada');
    const room = f.app.room;
    vi.spyOn(room, 'refreshSleeper').mockImplementation(() => {
      throw new Error('room refused');
    });
    const created = await owner.client.send('POST', '/api/characters', {
      body: { name: 'Newcomer', appearance: lookCode(3) },
    });
    expect(created.status).toBe(201);
    const id = created.json.id as number;
    expect(f.app.store.getCharacter(id)!.name).toBe('Newcomer');
    const renamed = await owner.client.send('PATCH', `/api/characters/${id}`, {
      body: { name: 'Renamed' },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.json.name).toBe('Renamed');
    expect(f.app.store.getCharacter(id)!.name).toBe('Renamed');
    const deleted = await owner.client.send('DELETE', `/api/characters/${id}`);
    expect(deleted.status).toBe(204);
    expect(f.app.store.getCharacter(id)).toBeUndefined();
  };

  it('when the listener throws, POST, PATCH and DELETE answer as usual', async () => {
    await writes(fx);
    expect(fx.logs.filter((l) => l.includes('room refused'))).toHaveLength(3);
  });

  it('when the listener and the logger both throw, the answers are the same', async () => {
    const down = await startWs({
      log: (m) => {
        if (m.includes('onCharacterChanged')) throw new Error('logger down');
      },
    });
    try {
      await writes(down);
    } finally {
      await down.stop();
    }
  });
});

describe('hostile upgrade targets', () => {
  const targets = ['//', '///', 'http://', 'http://[::1', '//host:99999/ws'];

  it.each(targets)('%s is answered 400 and the server goes on', async (target) => {
    const { client, ids } = await fx.player('Ada');
    const status = await rawUpgrade(fx.port, target, {
      Origin: ORIGIN,
      Cookie: client.cookie,
    });
    expect(status).toBe('HTTP/1.1 400 Bad Request');
    expect(await health()).toBe(200);
    const c = await fx.connect(client);
    await join(c, ids[0]);
  });
});

describe('every refusal absorbs an error on the raw socket', () => {
  const refusals: Record<string, (good: Record<string, string>) => Promise<string>> = {
    '404': (good) => rawUpgrade(fx.port, '/nope', good),
    '403': (good) => rawUpgrade(fx.port, '/ws', { ...good, Origin: 'http://evil.example' }),
    '401': () => rawUpgrade(fx.port, '/ws', { Origin: ORIGIN }),
    '400': (good) => rawUpgrade(fx.port, '//', good),
    '500': (good) => {
      vi.spyOn(fx.app.store, 'getPlayer').mockImplementationOnce(() => {
        throw new Error('db down');
      });
      return rawUpgrade(fx.port, '/ws', good);
    },
    '503': (good) => {
      fx.app.net.stop();
      return rawUpgrade(fx.port, '/ws', good);
    },
  };

  it.each(Object.keys(refusals))('%s: an error on the raw socket is absorbed', async (code) => {
    const { client } = await fx.player('Ada');
    // A second upgrade listener runs after the net layer's and captures the server-side socket.
    const sockets: Socket[] = [];
    fx.app.server.on('upgrade', (_req, socket) => sockets.push(socket as Socket));
    const status = await refusals[code]({ Origin: ORIGIN, Cookie: client.cookie });
    expect(status).toContain(code);
    await fx.wait(() => sockets.length === 1, 'the raw socket');
    expect(() => sockets[0].emit('error', new Error('read ECONNRESET'))).not.toThrow();
  });
});
