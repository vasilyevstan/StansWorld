import { describe, expect, it } from 'vitest';
import { createTestWorld } from './fixture';
import {
  DECK_BYTES,
  NAV_BYTES,
  TERRAIN_BYTES,
  TERRAIN_SIZE,
  heightsToTerrain,
  parseDecks,
  parseNav,
  parseTerrain,
  writeDecks,
  writeNav,
  writeTerrain,
  type Deck,
} from './formats';
import { WorldError } from './errors';
import { rng } from './testkit';

const terrainBytes = createTestWorld('a').terrain;
const decksBytes = createTestWorld('a').decks;
const navBytes = createTestWorld('a').nav;

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(WorldError);
    expect((e as WorldError).code).toBe(code);
    return;
  }
  throw new Error('expected a WorldError');
}

function patched(bytes: Uint8Array, at: number, ...values: number[]): Uint8Array {
  const out = new Uint8Array(bytes);
  values.forEach((v, i) => (out[at + i] = v));
  return out;
}

const deck: Deck = { centreX: 10, centreZ: 20, halfX: 3, halfZ: 4, yaw: 0.5, topY: 1.25 };

describe('sizes', () => {
  it('match the documented byte counts', () => {
    expect(TERRAIN_BYTES).toBe(526_354);
    expect(terrainBytes.length).toBe(TERRAIN_BYTES);
    expect(NAV_BYTES).toBe(262_144);
    expect(navBytes.length).toBe(262_144);
    expect(decksBytes.length).toBe(8 + DECK_BYTES);
  });
});

describe('terrain.bin', () => {
  it('round-trips byte for byte and reads the header', () => {
    const t = parseTerrain(terrainBytes);
    expect([t.width, t.height, t.minY, t.maxY]).toEqual([513, 513, -3, 2]);
    expect(writeTerrain(t)).toEqual(terrainBytes);
  });

  it('starts with SWT1 and stores little-endian fields', () => {
    expect(Array.from(terrainBytes.subarray(0, 8))).toEqual([0x53, 0x57, 0x54, 0x31, 1, 2, 1, 2]);
  });

  it('rejects truncated, extra, bad magic, bad version, bad size and bad range', () => {
    expectCode(() => parseTerrain(terrainBytes.subarray(0, TERRAIN_BYTES - 1)), 'bad_length');
    expectCode(() => parseTerrain(terrainBytes.subarray(0, 15)), 'bad_length');
    expectCode(() => parseTerrain(new Uint8Array(0)), 'bad_length');
    expectCode(() => parseTerrain(new Uint8Array([...terrainBytes, 0])), 'bad_length');
    expectCode(() => parseTerrain(patched(terrainBytes, 0, 0x58)), 'bad_magic');
    expectCode(() => parseTerrain(patched(terrainBytes, 3, 0x32)), 'bad_magic');
    expectCode(() => parseTerrain(patched(terrainBytes, 4, 0, 1)), 'bad_value');
    expectCode(() => parseTerrain(patched(terrainBytes, 6, 0, 0)), 'bad_value');
    // minY = NaN, maxY = +Infinity, minY above maxY
    expectCode(() => parseTerrain(patched(terrainBytes, 8, 0, 0, 0xc0, 0x7f)), 'bad_value');
    expectCode(() => parseTerrain(patched(terrainBytes, 12, 0, 0, 0x80, 0x7f)), 'bad_value');
    expectCode(() => parseTerrain(patched(terrainBytes, 8, 0, 0, 0x80, 0x40)), 'bad_value');
    expectCode(() => parseTerrain('nope' as unknown as Uint8Array), 'bad_argument');
  });

  it('parses a Buffer subarray and returns a copy', () => {
    const backing = Buffer.alloc(TERRAIN_BYTES + 10);
    backing.set(terrainBytes, 10);
    const t = parseTerrain(backing.subarray(10));
    const before = t.samples[12345];
    backing[10 + 16 + 2 * 12345] ^= 0xff;
    expect(t.samples[12345]).toBe(before);
    expect(writeTerrain(t)).toEqual(terrainBytes);
  });

  it('quantises heights to the documented value range', () => {
    const heights = new Float64Array(TERRAIN_SIZE * TERRAIN_SIZE).fill(1);
    heights[0] = -1;
    heights[1] = 3;
    const t = heightsToTerrain(heights);
    expect([t.minY, t.maxY, t.samples[0], t.samples[1], t.samples[2]]).toEqual([
      -1, 3, 0, 65535, 32768,
    ]);
  });

  it('refuses to write invalid data', () => {
    const t = parseTerrain(terrainBytes);
    expectCode(() => writeTerrain({ ...t, samples: new Uint16Array(5) }), 'bad_value');
    expectCode(() => writeTerrain({ ...t, minY: 5 }), 'bad_value');
  });
});

describe('decks.bin', () => {
  it('round-trips and starts with SWD1, count and a zero u16', () => {
    const bytes = writeDecks([deck, { ...deck, topY: -2 }]);
    expect(Array.from(bytes.subarray(0, 8))).toEqual([0x53, 0x57, 0x44, 0x31, 2, 0, 0, 0]);
    expect(bytes.length).toBe(8 + 2 * 24);
    const parsed = parseDecks(bytes);
    expect(parsed[0].topY).toBe(1.25);
    expect(parsed[1].topY).toBe(-2);
    expect(writeDecks(parsed)).toEqual(bytes);
  });

  it('validates the f32 values it writes, so it never writes a file its parser rejects', () => {
    for (const bad of [
      { ...deck, halfX: Number.MIN_VALUE },
      { ...deck, halfZ: Number.MIN_VALUE },
      { ...deck, halfX: 1e-46 },
      { ...deck, halfX: 1e39 },
      { ...deck, centreX: 1e39 },
    ]) {
      expectCode(() => writeDecks([bad]), 'bad_value');
    }
    // Values that round to the limit in f32 are accepted and survive the round trip.
    const edge: Deck = {
      centreX: 1024.0000001,
      centreZ: 0,
      halfX: 1024.0000001,
      halfZ: 0.1,
      yaw: 7.0000001,
      topY: 4096.0000001,
    };
    const bytes = writeDecks([edge]);
    const [back] = parseDecks(bytes);
    expect(back).toEqual({
      centreX: 1024,
      centreZ: 0,
      halfX: 1024,
      halfZ: Math.fround(0.1),
      yaw: Math.fround(7.0000001),
      topY: 4096,
    });
    expect(writeDecks([back])).toEqual(bytes);
  });

  it('accepts an empty list', () => {
    expect(parseDecks(writeDecks([]))).toEqual([]);
  });

  it('rejects truncated, extra, garbage and out-of-range input', () => {
    expectCode(() => parseDecks(decksBytes.subarray(0, decksBytes.length - 1)), 'bad_length');
    expectCode(() => parseDecks(decksBytes.subarray(0, 7)), 'bad_length');
    expectCode(() => parseDecks(new Uint8Array([...decksBytes, 0])), 'bad_length');
    expectCode(() => parseDecks(patched(decksBytes, 2, 0x58)), 'bad_magic');
    expectCode(() => parseDecks(patched(decksBytes, 5, 1)), 'bad_length'); // count 257
    expectCode(() => parseDecks(patched(decksBytes, 4, 0)), 'bad_length'); // count 0, 24 extra
    expectCode(() => parseDecks(patched(decksBytes, 6, 1)), 'bad_value'); // reserved
    expectCode(() => parseDecks(patched(decksBytes, 8 + 8, 0, 0, 0xc0, 0x7f)), 'bad_value'); // NaN halfX
    expectCode(() => parseDecks(patched(decksBytes, 8 + 8, 0, 0, 0, 0)), 'bad_value'); // halfX 0
    expectCode(() => parseDecks(patched(decksBytes, 8, 0, 0, 0x80, 0xc4)), 'bad_value'); // centre -1024
    expectCode(() => parseDecks(patched(decksBytes, 8 + 20, 0, 0x80, 0xa0, 0x45)), 'bad_value'); // topY 5120
    expectCode(() => parseDecks(patched(decksBytes, 8 + 16, 0, 0, 0x20, 0x41)), 'bad_value'); // yaw 10
  });

  it('never writes a file its own parser rejects: holes and non-object records throw bad_value', () => {
    const middleHole = new Array<unknown>(3);
    middleHole[0] = deck;
    middleHole[2] = deck;
    const bads: unknown[][] = [
      new Array<unknown>(1),
      [undefined],
      [null],
      middleHole,
      [deck, 5],
      ['deck'],
    ];
    for (const list of bads) {
      expectCode(() => writeDecks(list as never), 'bad_value');
    }
    const good = [deck, { ...deck, topY: -2 }];
    expect(parseDecks(writeDecks(good)).length).toBe(2);
    expect(writeDecks(parseDecks(writeDecks(good)))).toEqual(writeDecks(good));
  });

  it('refuses to write invalid decks', () => {
    expectCode(() => writeDecks([{ ...deck, halfZ: 0 }]), 'bad_value');
    expectCode(() => writeDecks([{ ...deck, topY: NaN }]), 'bad_value');
    expectCode(() => writeDecks([{ ...deck, centreX: 2000 }]), 'bad_value');
  });
});

describe('nav.bin', () => {
  it('round-trips and returns a copy', () => {
    const copy = parseNav(navBytes);
    expect(copy).toEqual(navBytes);
    expect(copy).not.toBe(navBytes);
    expect(writeNav(copy)).toEqual(navBytes);
    const buf = Buffer.from(navBytes);
    const parsed = parseNav(buf);
    buf[0] = 2;
    expect(parsed[0]).toBe(navBytes[0]);
  });

  it('rejects truncated, extra and out-of-range input', () => {
    expectCode(() => parseNav(navBytes.subarray(0, NAV_BYTES - 1)), 'bad_length');
    expectCode(() => parseNav(new Uint8Array([...navBytes, 0])), 'bad_length');
    expectCode(() => parseNav(new Uint8Array(0)), 'bad_length');
    expectCode(() => parseNav(patched(navBytes, 777, 3)), 'bad_value');
    expectCode(() => parseNav(patched(navBytes, NAV_BYTES - 1, 255)), 'bad_value');
    expectCode(() => parseNav(null as unknown as Uint8Array), 'bad_argument');
  });
});

describe('fuzz: only the typed error may escape', () => {
  const targets: [string, Uint8Array, (b: Uint8Array) => unknown, (r: never) => Uint8Array][] = [
    ['terrain', terrainBytes, parseTerrain, writeTerrain as never],
    ['decks', decksBytes, parseDecks, writeDecks as never],
    ['nav', navBytes, parseNav, writeNav as never],
  ];

  for (const [name, valid, parse, write] of targets) {
    it(`${name}: 300 seeded mutations`, () => {
      const rand = rng(0xc0ffee);
      let rejected = 0;
      for (let i = 0; i < 300; i++) {
        let bytes = new Uint8Array(valid);
        const kind = Math.floor(rand() * 6);
        const at = Math.floor(rand() * bytes.length);
        if (kind === 0) bytes[at] = Math.floor(rand() * 256);
        else if (kind === 1) bytes = bytes.slice(0, at);
        else if (kind === 2) {
          const longer = new Uint8Array(bytes.length + 1 + (i % 5));
          longer.set(bytes);
          longer.fill(i, bytes.length);
          bytes = longer;
        } else if (kind === 3)
          bytes[Math.floor(rand() * Math.min(32, bytes.length))] ^= 1 << (i % 8);
        else if (kind === 4) {
          bytes = new Uint8Array(Math.floor(rand() * 64));
          for (let k = 0; k < bytes.length; k++) bytes[k] = Math.floor(rand() * 256);
        } else bytes[at] = 0xff;
        let parsed: unknown;
        try {
          parsed = parse(bytes);
        } catch (e) {
          rejected++;
          expect(e).toBeInstanceOf(WorldError);
          continue;
        }
        const out = write(parsed as never);
        expect(out.length === bytes.length && out.every((v, k) => v === bytes[k])).toBe(true);
      }
      expect(rejected).toBeGreaterThan(50);
    }, 60_000);
  }
});
