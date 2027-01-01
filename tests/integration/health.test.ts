import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@stansworld/protocol';
import { createApp } from '../../apps/server/src/app';

const server = createApp();
let port = 0;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
});

const url = (path: string) => `http://127.0.0.1:${port}${path}`;

function rawStatus(target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: target, method: 'GET' }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('GET /api/health', () => {
  it('reports ok with the protocol version, uncached', async () => {
    const res = await fetch(url('/api/health'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      ok: true,
      service: 'stansworld',
      protocolVersion: PROTOCOL_VERSION,
    });
  });

  it('answers unknown paths with 404 and other methods with 405', async () => {
    expect((await fetch(url('/nope'))).status).toBe(404);
    const res = await fetch(url('/api/health'), { method: 'POST' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD');
  });

  it('survives a malformed request target and keeps serving', async () => {
    expect(await rawStatus('http://[')).toBe(400);
    expect((await fetch(url('/api/health'))).status).toBe(200);
  });
});
