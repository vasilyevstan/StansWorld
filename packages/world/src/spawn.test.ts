import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { WorldError } from './errors';
import { createTestWorld } from './fixture';
import { NAV_CELL_M, NAV_SIZE, writeDecks } from './formats';
import { worldHash } from './hash';
import { isWalkable, loadWorld } from './sample';
import { spawnPosition, wakeSpot } from './spawn';
import {
  BLOCKER_UNDER_DECK,
  fixtureWorld,
  NARROW_DECK,
  rng,
  worldWith,
  YAWED_DECK,
} from './testkit';

const world = fixtureWorld('a');
const fixture = createTestWorld('a');

// Brute force over every cell in row-major order, so the first of equal distances is the lowest row, then column.
function reference(x: number, z: number): { x: number; z: number } {
  let best: { d2: number; row: number; col: number } | undefined;
  for (let row = 0; row < NAV_SIZE; row++) {
    for (let col = 0; col < NAV_SIZE; col++) {
      const cx = (col + 0.5) * NAV_CELL_M;
      const cz = (row + 0.5) * NAV_CELL_M;
      if (!isWalkable(world, cx, cz)) continue;
      const d2 = (cx - x) ** 2 + (cz - z) ** 2;
      if (!best || d2 < best.d2) best = { d2, row, col };
    }
  }
  return { x: (best!.col + 0.5) * NAV_CELL_M, z: (best!.row + 0.5) * NAV_CELL_M };
}

describe('wakeSpot', () => {
  it('returns a walkable position unchanged, including on a deck', () => {
    expect(wakeSpot(world, { x: 50.123, z: 60.456 })).toEqual({ x: 50.123, z: 60.456 });
    expect(wakeSpot(world, { x: 300, z: 500 })).toEqual({ x: 300, z: 500 });
  });

  it('relocates a point beside a deck narrower than a cell and keeps one on the deck', () => {
    for (const deck of [NARROW_DECK, YAWED_DECK]) {
      const w = worldWith([deck]);
      expect(wakeSpot(w, { x: deck.centreX, z: deck.centreZ })).toEqual({
        x: deck.centreX,
        z: deck.centreZ,
      });
    }
    const w = worldWith([NARROW_DECK]);
    expect(wakeSpot(w, { x: 298.5, z: 500 })).toEqual({ x: 298.5, z: 500 });
    expect(wakeSpot(w, { x: 299.5, z: 500 })).toEqual({ x: 299.5, z: 500 });
    for (const x of [298.25, 298.3, 299.7]) {
      const p = wakeSpot(w, { x, z: 500 });
      expect(p).not.toEqual({ x, z: 500 });
      expect(isWalkable(w, p.x, p.z)).toBe(true);
    }
    // The nearest walkable centres are deck cell centres (299, 499) and (299, 501): a tie, lowest row.
    expect(wakeSpot(w, { x: 298.25, z: 500 })).toEqual({ x: 299, z: 499 });
    const y = worldWith([YAWED_DECK]);
    const off = wakeSpot(y, { x: 301.495, z: 501.495 });
    expect(isWalkable(y, off.x, off.z)).toBe(true);
    expect(off).not.toEqual({ x: 301.495, z: 501.495 });
    const over = worldWith([NARROW_DECK], [BLOCKER_UNDER_DECK]);
    expect(wakeSpot(over, { x: 299, z: 499 })).toEqual({ x: 299, z: 499 });
    expect(isWalkable(over, wakeSpot(over, { x: 298.3, z: 500 }).x, 500)).toBe(true);
    expect(wakeSpot(over, { x: 298.3, z: 500 })).not.toEqual({ x: 298.3, z: 500 });
  });

  it('moves a blocked position to the nearest walkable sample, ties by row then column', () => {
    // On the wall (cells 100 and 101, x 200 to 204): four cells tie, the lowest row and column wins.
    expect(wakeSpot(world, { x: 202, z: 250 })).toEqual({ x: 199, z: 249 });
    const p = wakeSpot(world, { x: 50, z: 500 });
    expect(isWalkable(world, p.x, p.z)).toBe(true);
    expect(p).toEqual(reference(50, 500));
  });

  it('matches a brute-force search on blocked positions, including ties', () => {
    const rand = rng(42);
    let blockedCount = 0;
    for (let i = 0; i < 120; i++) {
      const x = Math.floor(rand() * 1024);
      const z = Math.floor(rand() * 1024);
      const near = i % 2 ? { x: 196 + (x % 12), z: 100 + (z % 300) } : { x, z: 470 + (z % 60) };
      if (isWalkable(world, near.x, near.z)) continue;
      blockedCount++;
      expect(wakeSpot(world, near)).toEqual(reference(near.x, near.z));
    }
    expect(blockedCount).toBeGreaterThan(20);
  });

  it('breaks a tie between cells in different rows and columns by the lower row first', () => {
    const w = worldWith([]);
    w.nav.fill(2);
    w.nav[10 * 512 + 20] = 0;
    w.nav[20 * 512 + 10] = 0;
    // Both centres, (41, 21) and (21, 41), are the same distance from (31, 31).
    expect(wakeSpot(w, { x: 31, z: 31 })).toEqual({ x: 41, z: 21 });
  });

  it('rejects a position that is not finite or outside the world with bad_argument', () => {
    const codeOf = (p: { x: number; z: number }): unknown => {
      try {
        wakeSpot(world, p);
      } catch (e) {
        return e instanceof WorldError ? e.code : e;
      }
      return 'no error';
    };
    const max = Number.MAX_VALUE;
    for (const p of [
      { x: max, z: 100 },
      { x: 100, z: max },
      { x: -max, z: 100 },
      { x: NaN, z: 100 },
      { x: 100, z: Infinity },
      { x: -1, z: 10 },
      { x: -0.001, z: 10 },
      { x: 10, z: -5 },
      { x: 1024, z: 10 },
      { x: 10, z: 1024 },
      { x: 2000, z: 2000 },
    ]) {
      expect(codeOf(p), `${p.x},${p.z}`).toBe('bad_argument');
    }
    expect(wakeSpot(world, { x: 1023.99, z: 10 })).toEqual({ x: 1023.99, z: 10 });
    expect(wakeSpot(world, { x: 0, z: 0 })).toEqual({ x: 0, z: 0 });
  });

  it('throws the typed error when nothing is walkable and for bad input', () => {
    const none = worldWith([]);
    none.nav.fill(2);
    expect(() => wakeSpot(none, { x: 10, z: 10 })).toThrow(WorldError);
    expect(() => wakeSpot(world, { x: NaN, z: 1 })).toThrow(WorldError);
  });
});

describe('spawnPosition', () => {
  it('lands 2 to 4 m from the capsule on a walkable point, deterministically', () => {
    const seen = new Set<string>();
    for (let id = 0; id < 300; id++) {
      const p = spawnPosition(world, fixture.capsule, id);
      const d = Math.hypot(p.x - fixture.capsule.x, p.z - fixture.capsule.z);
      expect(d).toBeGreaterThanOrEqual(2 - 0.03);
      expect(d).toBeLessThanOrEqual(4 + 0.03);
      expect(isWalkable(world, p.x, p.z)).toBe(true);
      expect(spawnPosition(world, fixture.capsule, id)).toEqual(p);
      expect((p.x * 64) % 1).toBe(0);
      seen.add(`${p.x},${p.z}`);
    }
    expect(seen.size).toBeGreaterThan(250);
  });

  it('stays exactly 2 to 4 m from the capsule on the wire grid near the world edges', () => {
    const max = 1023.984375;
    const capsules = [
      { x: 0, z: 0 },
      { x: max, z: max },
      { x: 0, z: max },
      { x: max, z: 0 },
      { x: 0, z: 300 },
      { x: max, z: 300 },
      { x: 512, z: 0 },
      { x: 512, z: max },
      { x: 1, z: 1 },
      { x: max - 1, z: max - 1 },
      { x: 1, z: 700 },
      { x: max - 1, z: 700 },
      { x: 700, z: 1 },
      { x: 700, z: max - 1 },
      { x: 512, z: 300 },
    ];
    const ids = [...Array.from({ length: 4096 }, (_, i) => i), 2 ** 32, 2 ** 40 + 7];
    ids.push(Number.MAX_SAFE_INTEGER);
    const interior = { x: 512, z: 300 };
    for (const capsule of capsules) {
      for (const id of ids) {
        const p = spawnPosition(world, capsule, id);
        // The same radius, and an angle from the same 16-step ring, as for a capsule far from any
        // edge: a candidate outside the world is skipped, never clamped onto another point.
        const ref = spawnPosition(world, interior, id);
        const dr =
          Math.hypot(p.x - capsule.x, p.z - capsule.z) - Math.hypot(ref.x - 512, ref.z - 300);
        const steps =
          (Math.atan2(p.z - capsule.z, p.x - capsule.x) - Math.atan2(ref.z - 300, ref.x - 512)) /
          (Math.PI / 8);
        expect(
          Math.abs(dr),
          `ring radius, capsule ${capsule.x},${capsule.z} id ${id}`,
        ).toBeLessThan(0.025);
        expect(Math.abs(steps - Math.round(steps)) * (Math.PI / 8)).toBeLessThan(0.015);
        const r = Math.hypot(p.x - capsule.x, p.z - capsule.z);
        expect(r >= 2 && r <= 4, `capsule ${capsule.x},${capsule.z} id ${id} r ${r}`).toBe(true);
        expect((p.x * 64) % 1 === 0 && (p.z * 64) % 1 === 0).toBe(true);
        expect(isWalkable(world, p.x, p.z)).toBe(true);
        expect(spawnPosition(world, capsule, id)).toEqual(p);
      }
    }
  });

  it('throws no_walkable when every candidate on the ring is blocked', () => {
    const blocked = worldWith([], [{ kind: 'circle', x: 600, z: 700, radius: 6 }]);
    expect(() => spawnPosition(blocked, { x: 600, z: 700 }, 5)).toThrow(WorldError);
  });

  it('still lands on a walkable cell when part of the ring is blocked', () => {
    const wallSide = { x: 203, z: 250 };
    for (let id = 0; id < 100; id++) {
      const p = spawnPosition(world, wallSide, id);
      expect(isWalkable(world, p.x, p.z)).toBe(true);
      const d = Math.hypot(p.x - wallSide.x, p.z - wallSide.z);
      expect(d).toBeGreaterThanOrEqual(1.97);
      expect(d).toBeLessThanOrEqual(4.03);
    }
  });

  it('throws the typed error when the ring has no walkable point or the id is invalid', () => {
    const none = worldWith([]);
    none.nav.fill(2);
    expect(() => spawnPosition(none, { x: 100, z: 100 }, 1)).toThrow(WorldError);
    expect(() => spawnPosition(world, fixture.capsule, -1)).toThrow(WorldError);
    expect(() => spawnPosition(world, fixture.capsule, 1.5)).toThrow(WorldError);
  });
});

describe('worldHash', () => {
  const { terrain, decks, nav } = fixture;

  it('is CRC-32 IEEE over the length-prefixed parts, as a u32', () => {
    const chunks = [terrain, decks, nav].flatMap((p) => {
      const len = new Uint8Array(4);
      new DataView(len.buffer).setUint32(0, p.length, true);
      return [len, p];
    });
    const h = worldHash(terrain, decks, nav);
    expect(h).toBe(crc32(Buffer.concat(chunks)));
    expect(Number.isInteger(h) && h >= 0 && h <= 0xffffffff).toBe(true);
    expect(worldHash(terrain, decks, nav)).toBe(h);
  });

  it('changes for a single flipped byte in each part', () => {
    const h = worldHash(terrain, decks, nav);
    const flip = (b: Uint8Array, i: number) => {
      const c = new Uint8Array(b);
      c[i] ^= 1;
      return c;
    };
    for (const i of [0, 20, 1000, terrain.length - 1]) {
      expect(worldHash(flip(terrain, i), decks, nav)).not.toBe(h);
    }
    for (const i of [0, 9, decks.length - 1]) {
      expect(worldHash(terrain, flip(decks, i), nav)).not.toBe(h);
    }
    for (const i of [0, 5000, nav.length - 1]) {
      expect(worldHash(terrain, decks, flip(nav, i))).not.toBe(h);
    }
  });

  it('pins the fixture hashes (they changed once, when decks stopped being baked into nav)', () => {
    const a = createTestWorld('a');
    const b = createTestWorld('b');
    expect(worldHash(a.terrain, a.decks, a.nav)).toBe(1959417345);
    expect(worldHash(b.terrain, b.decks, b.nav)).toBe(4060547659);
  });

  it('differs between the fixture variants and when a byte moves between parts', () => {
    const b = createTestWorld('b');
    const h = worldHash(terrain, decks, nav);
    expect(worldHash(b.terrain, b.decks, b.nav)).not.toBe(h);
    const moved = worldHash(new Uint8Array([...terrain, decks[0]]), decks.subarray(1), nav);
    expect(moved).not.toBe(h);
  });
});

// Witnesses for the inclusive snapped bounds. On open nav with the capsule at (500, 500) the raw
// ring point of these ids is within 0.011 m of (502, 500) and (496, 500), so after snapping to the
// 1/64 m grid the radius is exactly 2 m and exactly 4 m.
describe('spawn ring bounds are inclusive after snapping', () => {
  const open = loadWorld({
    terrain: fixture.terrain,
    decks: writeDecks([]),
    nav: new Uint8Array(NAV_SIZE * NAV_SIZE),
  });
  const capsule = { x: 500, z: 500 };

  it('id 6891 lands exactly on the 2 m lower bound', () => {
    expect(spawnPosition(open, capsule, 6891)).toEqual({ x: 502, z: 500 });
  });

  it('id 189257 lands exactly on the 4 m upper bound', () => {
    expect(spawnPosition(open, capsule, 189257)).toEqual({ x: 496, z: 500 });
  });
});
