import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  encodeClientFrame,
  encodeServerFrame,
  decodeServerFrame,
  encodeServerMessage,
  type ClientMessage,
  type ServerMessage,
} from './index';

// A digest of what the encoder writes (bytes, or the error text) for a fixed seeded corpus of
// valid and invalid messages, taken from the encoder before its buffer was rewritten. Any change in
// a byte, a validation or an error message changes it.
const GOLDEN = 'ed2d9cc99986f37264e65774b2e6f9f60d6aed9a28a09ab8b1036cf709ae79e4';

function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('the encoder writes the same bytes as before', () => {
  it('a seeded corpus of valid and invalid messages keeps its digest', () => {
    const rand = prng(20270101);
    const int = (max: number): number => Math.floor(rand() * (max + 1));
    // Mostly in range, sometimes just past it, negative or fractional, to reach every validation.
    let clean = true;
    const pick = (max: number): number => {
      const r = clean ? 0 : rand();
      if (r < 0.9) return int(max);
      if (r < 0.93) return max + 1;
      if (r < 0.96) return -1;
      if (r < 0.98) return int(max) + 0.5;
      return NaN;
    };
    const varint = (): number => pick(268_435_455);
    const state = (): number => (rand() < 0.95 ? int(4) : int(255));
    const appearance = (): Uint8Array => {
      const a = new Uint8Array(rand() < 0.95 ? 24 : 23);
      for (let i = 0; i < 19; i++) a[i] = int(255);
      if (rand() < 0.03) a[20] = 1;
      return a;
    };
    const name = (): string => {
      const pool = ['a', 'Zoë', '雪', 'x'.repeat(30), '', '\ud800', '😀'];
      return pool[int(pool.length - 1)];
    };
    const mover = () => ({
      slot: pick(255),
      x: pick(65_535),
      z: pick(65_535),
      heading: pick(255),
      state: state(),
    });
    const server = (): ServerMessage => {
      switch (int(12)) {
        case 0:
          return {
            type: 'WELCOME',
            version: pick(255),
            slot: pick(255),
            epoch: pick(2 ** 48 - 1),
            serverTime: pick(2 ** 48 - 1),
            seed: pick(0xffffffff),
            worldHash: pick(0xffffffff),
            spawnX: pick(65_535),
            spawnZ: pick(65_535),
            spawnHeading: pick(255),
            tickRate: pick(255),
          };
        case 1:
          return {
            type: 'CELL',
            cell: pick(255),
            overflow: varint(),
            sleepers: Array.from({ length: int(40) }, () => ({
              id: varint(),
              x: pick(65_535),
              z: pick(65_535),
              heading: pick(255),
              revision: varint(),
            })),
          };
        case 2:
          return { type: 'CELL_DROP', cell: pick(255) };
        case 3:
          return { type: 'ENTER', id: varint(), revision: varint(), ...mover() };
        case 4:
          return { type: 'LEAVE', slot: pick(255), reason: int(3) };
        case 5:
          return {
            type: 'UPDATE',
            tick: pick(255),
            movers: Array.from({ length: int(120) }, mover),
          };
        case 6:
          return {
            type: 'SLEEP',
            slot: pick(255),
            x: pick(65_535),
            z: pick(65_535),
            heading: pick(255),
          };
        case 7:
          return { type: 'FORGET', id: varint(), reason: int(3) };
        case 8:
          return {
            type: 'PROFILE',
            id: varint(),
            revision: varint(),
            name: name(),
            appearance: appearance(),
          };
        case 9:
          return { type: 'CORRECT', x: pick(65_535), z: pick(65_535), heading: pick(255) };
        case 10:
          return { type: 'REJECT', reason: int(6) };
        case 11:
          return { type: 'PONG', t: pick(0xffffffff), serverTime: pick(2 ** 48 - 1) };
        default:
          return { type: 'BYE', reason: int(6) };
      }
    };
    const client = (): ClientMessage => {
      switch (int(9)) {
        case 0:
          return { type: 'HELLO', version: pick(255), characterId: varint() };
        case 1:
          return { type: 'RESUME', version: pick(255), characterId: varint() };
        case 2:
          return {
            type: 'MOVE',
            x: pick(65_535),
            z: pick(65_535),
            heading: pick(255),
            state: state(),
          };
        case 3:
          return { type: 'HEARTBEAT' };
        case 4:
          return { type: 'ACTIVE' };
        case 5:
          return { type: 'SLEEP' };
        case 6:
          return { type: 'APPEARANCE', code: appearance() };
        case 7:
          return { type: 'RENAME', name: name() };
        case 8:
          return { type: 'PROFILE_REQ', ids: Array.from({ length: int(10) }, varint) };
        default:
          return { type: 'PING', t: pick(0xffffffff) };
      }
    };
    const hash = createHash('sha256');
    let ok = 0;
    let bad = 0;
    const record = (run: () => Uint8Array): void => {
      try {
        const bytes = run();
        ok += 1;
        hash.update(`ok ${bytes.length}:`);
        hash.update(bytes);
      } catch (error) {
        bad += 1;
        hash.update(`err ${String((error as Error).message)}`);
      }
    };
    for (let i = 0; i < 6000; i++) {
      // One message in eight may carry bad values; the rest are valid so the bytes are compared.
      clean = rand() < 0.875;
      const many = Array.from({ length: 1 + int(3) }, server);
      clean = rand() < 0.875;
      record(() => encodeServerFrame(many));
      record(() => encodeServerMessage(many[0]));
      clean = rand() < 0.875;
      const clients = Array.from({ length: 1 + int(3) }, client);
      record(() => encodeClientFrame(clients));
    }
    expect(ok).toBeGreaterThan(12_000);
    expect(bad).toBeGreaterThan(1_000);
    expect(hash.digest('hex')).toBe(GOLDEN);
  });

  it('a frame far past the first buffer, of names and looks written as raw bytes, round-trips', () => {
    const messages: ServerMessage[] = Array.from({ length: 90 }, (_, i) => ({
      type: 'PROFILE',
      id: i,
      revision: i + 1,
      name: `Name${i}`,
      appearance: Uint8Array.from({ length: 24 }, (_, k) => (k < 19 ? (i + k) & 0x0f : 0)),
    }));
    const bytes = encodeServerFrame(messages);
    expect(bytes.length).toBeGreaterThan(3000);
    expect(decodeServerFrame(bytes)).toEqual(messages);
  });
});
