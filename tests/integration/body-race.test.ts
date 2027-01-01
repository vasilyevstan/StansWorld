import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeWebp } from '../../apps/server/src/testing';
import {
  Client,
  ORIGIN,
  lookCode,
  playerIdOf,
  snapshot,
  startHarness,
  withCharacter,
  type Harness,
} from './harness';

const TTL = 7 * 24 * 3_600_000;

let h: Harness;
let ada: Client;
beforeEach(async () => {
  h = await startHarness();
  ada = new Client(h);
});
afterEach(() => h.close());

// Sends the headers and half of the body, runs `between`, then sends the rest: the server is
// awaiting the body while `between` changes the world.
async function sendWithPendingBody(
  method: string,
  path: string,
  type: string,
  body: Uint8Array,
  between: () => void,
): Promise<{ status: number; json: unknown }> {
  const url = new URL(h.url(path));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        path,
        method,
        headers: {
          cookie: ada.cookie,
          origin: ORIGIN,
          'content-type': type,
          'content-length': body.length,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined });
        });
      },
    );
    req.on('error', reject);
    const half = Math.floor(body.length / 2);
    req.write(body.subarray(0, half));
    setTimeout(() => {
      try {
        between();
        req.end(body.subarray(half));
      } catch (error) {
        reject(error);
      }
    }, 50);
  });
}

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe('a write re-checks the character after its body has been read', () => {
  it('PATCH started at TTL - 1 ms and finished after the TTL is 404, saving nothing', async () => {
    const created = await withCharacter(ada);
    h.clock.advance(TTL - 1);
    const before = snapshot(h, ada);
    const res = await sendWithPendingBody(
      'PATCH',
      `/api/characters/${created.id}`,
      'application/json',
      json({ name: 'Bea' }),
      () => h.clock.advance(1),
    );
    expect(res.status).toBe(404);
    expect(snapshot(h, ada)).toBe(before);
    expect(h.store.getCharacter(created.id)?.revision).toBe(1);
  });

  it('PATCH while another writer wakes the character is 409, saving nothing', async () => {
    const created = await withCharacter(ada);
    const before = snapshot(h, ada);
    const res = await sendWithPendingBody(
      'PATCH',
      `/api/characters/${created.id}`,
      'application/json',
      json({ name: 'Bea', appearance: lookCode(5) }),
      () => {
        h.store.wakeCharacter(playerIdOf(ada), created.id);
      },
    );
    expect(res.status).toBe(409);
    const row = h.store.getCharacter(created.id)!;
    expect([row.name, row.revision]).toEqual(['Ada', 1]);
    expect(snapshot(h, ada)).not.toBe(before); // only the wake changed state
    expect(row.state).toBe(1);
  });

  it('a refused re-check spends no rate-limit token', async () => {
    const created = await withCharacter(ada);
    h.clock.advance(TTL - 1);
    await sendWithPendingBody(
      'PATCH',
      `/api/characters/${created.id}`,
      'application/json',
      json({ name: 'Bea' }),
      () => h.clock.advance(1),
    );
    const other = await withCharacter(ada, 'Cy');
    const res = await ada.send('PATCH', `/api/characters/${other.id}`, { body: { name: 'Di' } });
    expect(res.status).toBe(200);
  });

  it('PUT thumb whose body finishes after the TTL is 404 and stores nothing', async () => {
    const created = await withCharacter(ada);
    h.clock.advance(TTL - 1);
    const res = await sendWithPendingBody(
      'PUT',
      `/api/characters/${created.id}/thumb`,
      'image/webp',
      fakeWebp(80),
      () => h.clock.advance(1),
    );
    expect(res.status).toBe(404);
    expect(h.store.getThumb(created.id)).toBeUndefined();
  });
});
