import { createTestWorld, groundY, loadWorld } from '@stansworld/world';
import { describe, expect, it } from 'vitest';
import {
  FIXTURE_CAPSULE_HEIGHT_M,
  FIXTURE_WALL_HEIGHT_M,
  decksToProps,
  fixtureProps,
} from './props';

const files = createTestWorld('a');
const world = loadWorld(files);

describe('props', () => {
  it('draws the wall from the fixture layout at its height above the ground', () => {
    const [wall] = fixtureProps();
    expect(wall).toMatchObject({
      kind: 'box',
      role: 'wall',
      centreX: 202,
      centreZ: 250,
      halfX: 2,
      halfZ: 150,
    });
    if (wall.kind !== 'box') throw new Error('wall is a box');
    expect(wall.y1 - wall.y0).toBe(FIXTURE_WALL_HEIGHT_M);
    expect(wall.y0).toBe(files.layout.groundY);
  });

  it('draws the capsule at the landing site', () => {
    const capsule = fixtureProps()[1];
    expect(capsule).toMatchObject({
      kind: 'cylinder',
      role: 'capsule',
      x: 100,
      z: 300,
      radius: 1.5,
    });
    expect(capsule.y1 - capsule.y0).toBe(FIXTURE_CAPSULE_HEIGHT_M);
  });

  it('makes a slab of every deck that ends at its walking surface', () => {
    const slabs = decksToProps(world.decks);
    expect(slabs).toHaveLength(world.decks.length);
    expect(slabs.length).toBeGreaterThan(0);
    for (const [i, slab] of slabs.entries()) {
      const d = world.decks[i];
      expect(slab.y1).toBe(d.topY);
      expect(slab.y1 - slab.y0).toBeCloseTo(0.3, 9);
      expect(groundY(world, d.centreX, d.centreZ)).toBe(slab.y1);
    }
  });
});
