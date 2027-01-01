import { describe, expect, it } from 'vitest';
import { createTestWorld, TEST_WATER_LEVEL } from './fixture';
import { heightsToTerrain, Nav, TERRAIN_SIZE, type Deck } from './formats';
import { buildNav } from './nav';
import { WorldError } from './errors';
import { deckTopAt, groundY, heightAt, insideWorld, isWalkable, loadWorld, navAt } from './sample';
import { BLOCKER_UNDER_DECK, fixtureWorld, NARROW_DECK, worldWith, YAWED_DECK } from './testkit';

function grid(fn: (x: number, z: number) => number): Float64Array {
  const h = new Float64Array(TERRAIN_SIZE * TERRAIN_SIZE);
  for (let j = 0; j < TERRAIN_SIZE; j++) {
    for (let i = 0; i < TERRAIN_SIZE; i++) h[j * TERRAIN_SIZE + i] = fn(i * 2, j * 2);
  }
  return h;
}

describe('heightAt', () => {
  it('is exact at samples and bilinear between them', () => {
    const t = heightsToTerrain(grid((x, z) => 0.01 * x + 0.02 * z));
    expect(heightAt(t, 100, 40)).toBeCloseTo(1.8, 3);
    expect(heightAt(t, 101, 41)).toBeCloseTo(0.01 * 101 + 0.02 * 41, 3);
    const corner = heightsToTerrain(grid((x, z) => (x === 0 && z === 0 ? 4 : 0)));
    expect(heightAt(corner, 1, 1)).toBeCloseTo(1, 3);
    expect(heightAt(corner, 1, 0)).toBeCloseTo(2, 3);
  });

  it('decodes y = minY + v / 65535 * (maxY - minY)', () => {
    const t = heightsToTerrain(grid(() => 5));
    t.samples[0] = 0;
    t.minY = 10;
    t.maxY = 20;
    expect(heightAt(t, 0, 0)).toBe(10);
    t.samples[0] = 65535;
    expect(heightAt(t, 0, 0)).toBe(20);
    t.samples[0] = 32768;
    expect(heightAt(t, 0, 0)).toBeCloseTo(10 + (32768 / 65535) * 10, 12);
  });

  it('clamps outside the world and rejects non-finite input', () => {
    const t = heightsToTerrain(grid((x) => x / 100));
    expect(heightAt(t, -50, 0)).toBe(heightAt(t, 0, 0));
    expect(heightAt(t, 5000, 0)).toBe(heightAt(t, 1024, 0));
    expect(() => heightAt(t, NaN, 0)).toThrow(WorldError);
  });
});

describe('navAt', () => {
  const world = fixtureWorld();

  it('uses cell (floor(x / 2), floor(z / 2)) and blocks outside the world', () => {
    const nav = new Uint8Array(512 * 512);
    nav[3 * 512 + 5] = Nav.wade;
    expect(navAt(nav, 10, 6)).toBe(Nav.wade);
    expect(navAt(nav, 11.999, 7.999)).toBe(Nav.wade);
    expect(navAt(nav, 12, 6)).toBe(Nav.walkable);
    expect(navAt(nav, 9.999, 6)).toBe(Nav.walkable);
    expect(navAt(nav, 10, 5.999)).toBe(Nav.walkable);
    for (const [x, z] of [
      [-0.001, 10],
      [10, -0.001],
      [1024, 10],
      [10, 1024],
      [NaN, 1],
      [1, Infinity],
    ]) {
      expect(navAt(nav, x, z)).toBe(Nav.blocked);
      expect(isWalkable(world, x, z)).toBe(false);
    }
    expect(insideWorld(1023.99, 0)).toBe(true);
    expect(isWalkable(world, 1023.99, 10)).toBe(true);
  });
});

describe('deck sampling', () => {
  const world = fixtureWorld();
  const jetty = world.decks[0];

  it('groundY is the deck top on the deck and the terrain height off it', () => {
    expect(jetty.topY).toBe(2.5);
    expect(groundY(world, 300, 500)).toBe(2.5);
    expect(groundY(world, 297.6, 492)).toBe(2.5);
    expect(groundY(world, 297.4, 500)).toBe(heightAt(world.terrain, 297.4, 500));
    expect(groundY(world, 297.4, 500)).toBeCloseTo(-3, 3);
    expect(groundY(world, 300, 60)).toBeCloseTo(2, 3);
    expect(groundY(world, 300, 471.9)).toBeCloseTo(2, 3);
  });

  it('takes the highest deck where several overlap', () => {
    const decks: Deck[] = [
      { centreX: 50, centreZ: 50, halfX: 5, halfZ: 5, yaw: 0, topY: 3 },
      { centreX: 52, centreZ: 50, halfX: 5, halfZ: 5, yaw: 0, topY: 4 },
      { centreX: 48, centreZ: 50, halfX: 5, halfZ: 5, yaw: 0, topY: 3.5 },
    ];
    expect(deckTopAt(decks, 50, 50)).toBe(4);
    expect(deckTopAt(decks, 44, 50)).toBe(3.5);
    expect(deckTopAt(decks, 100, 50)).toBeUndefined();
  });

  it('uses exact oriented geometry for a yawed deck', () => {
    const d: Deck = { centreX: 100, centreZ: 100, halfX: 10, halfZ: 1, yaw: Math.PI / 2, topY: 2 };
    // Local x turned onto world z: long in z, thin in x.
    expect(deckTopAt([d], 100.9, 108)).toBe(2);
    expect(deckTopAt([d], 101.1, 108)).toBeUndefined();
    expect(deckTopAt([d], 100, 110.1)).toBeUndefined();
    const diag: Deck = { ...d, yaw: Math.PI / 4 };
    expect(deckTopAt([diag], 100 + 5, 100 + 5)).toBe(2);
    expect(deckTopAt([diag], 100 + 5, 100 - 5)).toBeUndefined();
  });

  it('walks across the deck: every point on it is walkable, deep water beside it is not', () => {
    for (let z = 472; z <= 512; z += 0.5) expect(isWalkable(world, 300, z)).toBe(true);
    expect(isWalkable(world, 296, 492)).toBe(false);
    expect(isWalkable(world, 304, 492)).toBe(false);
    expect(isWalkable(world, 300, 512.5)).toBe(false);
  });

  it('prefers the deck footprint over a blocked nav cell at the 2 m boundary', () => {
    // Deck x is 297.5 to 302.5; cell 148 (296 to 298) has its centre at 297, off the deck: blocked.
    expect(navAt(world.nav, 297.7, 492)).toBe(Nav.blocked);
    expect(isWalkable(world, 297.7, 492)).toBe(true);
    // Cell 151 (302 to 304), centre 303, is blocked and 302.7 is off the deck.
    expect(navAt(world.nav, 302.2, 492)).toBe(Nav.blocked);
    expect(isWalkable(world, 302.2, 492)).toBe(true);
    expect(isWalkable(world, 302.7, 492)).toBe(false);
  });

  it('is not walkable next to a deck narrower than a cell, on the deck and on its exact edge it is', () => {
    const w = worldWith([NARROW_DECK]);
    // Cell 149 (x 298 to 300, centre 299) has its centre on the deck; its nav byte is deep water.
    expect(navAt(w.nav, 299, 500)).toBe(Nav.blocked);
    for (const x of [298.25, 298.3, 298.49, 299.51, 299.7, 299.99]) {
      expect(isWalkable(w, x, 500)).toBe(false);
      expect(deckTopAt(w.decks, x, 500)).toBeUndefined();
      expect(groundY(w, x, 500)).toBeCloseTo(-3, 3);
    }
    for (const x of [298.5, 298.55, 299, 299.45, 299.5]) {
      expect(isWalkable(w, x, 500)).toBe(true);
      expect(groundY(w, x, 500)).toBe(2.5);
    }
  });

  it('applies a yawed deck exactly, not by cell', () => {
    const w = worldWith([YAWED_DECK]);
    const s = Math.SQRT1_2;
    const at = (lx: number, lz: number) => [301 + lx * s - lz * s, 501 + lx * s + lz * s];
    for (const [lx, lz] of [
      [0, 0],
      [0.45, 5],
      [-0.45, -5],
      [0.45, 11.9],
    ]) {
      const [x, z] = at(lx, lz);
      expect(isWalkable(w, x, z)).toBe(true);
      expect(groundY(w, x, z)).toBe(2.5);
    }
    for (const [lx, lz] of [
      [0.7, 0],
      [-0.7, 5],
      [0.55, -5],
      [0.2, 12.2],
    ]) {
      const [x, z] = at(lx, lz);
      expect(isWalkable(w, x, z)).toBe(false);
    }
  });

  it('does not let a deck open the blocked cells around it', () => {
    const w = worldWith([NARROW_DECK], [BLOCKER_UNDER_DECK]);
    expect(navAt(w.nav, 299, 500)).toBe(Nav.blocked);
    expect(isWalkable(w, 299, 500)).toBe(true);
    expect(isWalkable(w, 298.5, 499)).toBe(true);
    expect(isWalkable(w, 298.25, 500)).toBe(false);
    expect(isWalkable(w, 299.7, 500)).toBe(false);
    expect(isWalkable(w, 301, 500)).toBe(false);
  });
});

describe('buildNav parameter limits', () => {
  const terrain = heightsToTerrain(grid(() => 50));
  it('rejects overrides looser than the plan limits and stricter or equal ones pass', () => {
    const base = { waterLevel: 0 };
    for (const p of [
      { ...base, maxSlopeDeg: 35.01 },
      { ...base, maxSlopeDeg: 90 },
      { ...base, maxSlopeDeg: -1 },
      { ...base, wadeDepth: 0.51 },
      { ...base, wadeDepth: 3 },
      { ...base, wadeDepth: -0.1 },
    ]) {
      expect(() => buildNav(terrain, [], p), JSON.stringify(p)).toThrow(WorldError);
    }
    expect(() => buildNav(terrain, [], { ...base, maxSlopeDeg: 35, wadeDepth: 0.5 })).not.toThrow();
    expect(() => buildNav(terrain, [], { ...base, maxSlopeDeg: 20, wadeDepth: 0.2 })).not.toThrow();
  });
});

describe('buildNav', () => {
  const opts = { waterLevel: 0 };
  const cell = (nav: Uint8Array, x: number, z: number) =>
    nav[Math.floor(z / 2) * 512 + Math.floor(x / 2)];

  it('walkable up to 35 degrees and blocked above', () => {
    const tan = (deg: number) => Math.tan((deg * Math.PI) / 180);
    const low = buildNav(heightsToTerrain(grid((x) => 50 + tan(34) * x)), [], opts);
    const high = buildNav(heightsToTerrain(grid((x) => 50 + tan(36) * x)), [], opts);
    expect(cell(low, 500, 500)).toBe(Nav.walkable);
    expect(cell(high, 500, 500)).toBe(Nav.blocked);
  });

  it('wades up to 0.5 m of water and blocks deeper water', () => {
    const terrain = heightsToTerrain(grid((_x, z) => (z < 200 ? 0.1 : z < 400 ? -0.4 : -0.6)));
    const nav = buildNav(terrain, [], opts);
    expect(cell(nav, 500, 100)).toBe(Nav.walkable);
    expect(cell(nav, 500, 300)).toBe(Nav.wade);
    expect(cell(nav, 500, 500)).toBe(Nav.blocked);
    const raised = buildNav(terrain, [], { waterLevel: 0.3 });
    expect(cell(raised, 500, 100)).toBe(Nav.wade);
    expect(cell(raised, 500, 300)).toBe(Nav.blocked);
  });

  it('is the underlying classification only: blockers, slope and water, never a deck', () => {
    const terrain = heightsToTerrain(grid(() => -3));
    const nav = buildNav(terrain, [{ kind: 'circle', x: 101, z: 101, radius: 1 }], opts);
    expect(cell(nav, 100, 100)).toBe(Nav.blocked);
    expect(cell(nav, 105, 100)).toBe(Nav.blocked);
    // A world with a deck has the same nav bytes as one without: the deck applies in isWalkable.
    const a = worldWith([]);
    const b = worldWith([NARROW_DECK]);
    expect(same(a.nav, b.nav)).toBe(true);
    expect(cell(b.nav, 299, 500)).toBe(Nav.blocked);
    const flat = heightsToTerrain(grid(() => 1));
    const blocked = buildNav(
      flat,
      [
        { kind: 'circle', x: 300, z: 300, radius: 3 },
        { kind: 'box', centreX: 400, centreZ: 400, halfX: 5, halfZ: 1, yaw: Math.PI / 2 },
      ],
      opts,
    );
    expect(cell(blocked, 300, 300)).toBe(Nav.blocked);
    expect(cell(blocked, 303.9, 300)).toBe(Nav.walkable);
    expect(cell(blocked, 400, 404)).toBe(Nav.blocked);
    expect(cell(blocked, 404, 400)).toBe(Nav.walkable);
    expect(cell(blocked, 100, 100)).toBe(Nav.walkable);
  });

  it('is deterministic', () => {
    expect(same(createTestWorld('a').nav, createTestWorld('a').nav)).toBe(true);
  });
});

// A boolean comparison: vitest's structural diff of a 500 KB array is very slow on failure.
function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

describe('createTestWorld', () => {
  it('is deterministic byte for byte and the two variants differ', () => {
    for (const v of ['a', 'b'] as const) {
      const one = createTestWorld(v);
      const two = createTestWorld(v);
      expect(same(one.terrain, two.terrain)).toBe(true);
      expect(same(one.decks, two.decks)).toBe(true);
      expect(same(one.nav, two.nav)).toBe(true);
      expect(one.capsule).toEqual(two.capsule);
    }
    const a = createTestWorld('a');
    const b = createTestWorld('b');
    expect(same(a.terrain, b.terrain)).toBe(false);
    expect(same(a.decks, b.decks)).toBe(false);
    expect(same(a.nav, b.nav)).toBe(false);
    expect(a.capsule).not.toEqual(b.capsule);
    expect(a.nav.length).toBe(256 * 1024);
  });

  it('accepts only the variants a and b', () => {
    for (const bad of ['c', 'toString', '__proto__', 'constructor', '', undefined, 1] as never[]) {
      expect(() => createTestWorld(bad), String(bad)).toThrow(WorldError);
    }
  });

  it('has flat ground, deep water, a wall, a jetty and a blocked capsule footprint', () => {
    for (const v of ['a', 'b'] as const) {
      const t = createTestWorld(v);
      const w = loadWorld(t);
      const { waterZ, wall, jetty } = t.layout;
      expect(heightAt(w.terrain, 50, 50)).toBeCloseTo(t.layout.groundY, 3);
      const mid = (waterZ[0] + waterZ[1]) / 2;
      expect(heightAt(w.terrain, 50, mid)).toBeCloseTo(-3, 3);
      expect(navAt(w.nav, 50, mid)).toBe(Nav.blocked);
      expect(heightAt(w.terrain, 50, mid) < TEST_WATER_LEVEL - 0.5).toBe(true);
      expect(navAt(w.nav, wall.centreX, wall.centreZ)).toBe(Nav.blocked);
      expect(navAt(w.nav, wall.centreX, wall.centreZ + wall.halfZ + 10)).toBe(Nav.walkable);
      expect(isWalkable(w, jetty.centreX, mid)).toBe(true);
      expect(w.decks).toHaveLength(1);
      expect(navAt(w.nav, t.capsule.x, t.capsule.z)).toBe(Nav.blocked);
      const wade = [...w.nav].filter((n) => n === Nav.wade).length;
      expect(wade).toBeGreaterThan(0);
    }
  });
});
