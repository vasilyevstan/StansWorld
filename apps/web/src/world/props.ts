import { createTestWorld, type Deck, type TestWorldVariant } from '@stansworld/world';

// Solid things the scene draws and the camera must not pass through. A box is a footprint (the
// deck convention: `yaw` turns local x towards +z) between two heights; a cylinder is a circle.
export interface BoxProp {
  kind: 'box';
  role: 'wall' | 'deck';
  centreX: number;
  centreZ: number;
  halfX: number;
  halfZ: number;
  yaw: number;
  y0: number;
  y1: number;
}

export interface CylinderProp {
  kind: 'cylinder';
  role: 'capsule';
  x: number;
  z: number;
  radius: number;
  y0: number;
  y1: number;
}

export type Prop = BoxProp | CylinderProp;

export const DECK_SLAB_M = 0.3;
export const FIXTURE_WALL_HEIGHT_M = 3;
export const FIXTURE_CAPSULE_HEIGHT_M = 2.2;

// Every deck of a world pack, as a slab under its walking surface.
export function decksToProps(decks: readonly Deck[]): BoxProp[] {
  return decks.map((d) => ({
    kind: 'box',
    role: 'deck',
    centreX: d.centreX,
    centreZ: d.centreZ,
    halfX: d.halfX,
    halfZ: d.halfZ,
    yaw: d.yaw,
    y0: d.topY - DECK_SLAB_M,
    y1: d.topY,
  }));
}

// FIXTURE ONLY: the wall and the landing capsule exist in the test world's nav bytes and layout and
// in no pack file, so they are drawn from `createTestWorld(...).layout`. The real island's
// placements (M4) replace this function; decks come from the pack through `decksToProps`.
export function fixtureProps(variant: TestWorldVariant = 'a'): Prop[] {
  const world = createTestWorld(variant);
  const { wall, groundY } = world.layout;
  return [
    {
      kind: 'box',
      role: 'wall',
      centreX: wall.centreX,
      centreZ: wall.centreZ,
      halfX: wall.halfX,
      halfZ: wall.halfZ,
      yaw: wall.yaw,
      y0: groundY,
      y1: groundY + FIXTURE_WALL_HEIGHT_M,
    },
    {
      kind: 'cylinder',
      role: 'capsule',
      x: world.capsule.x,
      z: world.capsule.z,
      radius: 1.5,
      y0: groundY,
      y1: groundY + FIXTURE_CAPSULE_HEIGHT_M,
    },
  ];
}
