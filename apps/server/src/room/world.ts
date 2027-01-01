import { WORLD_SIZE_M } from '@stansworld/protocol';
import { loadWorld, worldHash, type Point, type World, type WorldFiles } from '@stansworld/world';
import { RoomError } from './errors';

// The world the room validates against, with the hash WELCOME carries. The hash is derived from
// the same three files the world was parsed from, so the client can compare it with its own pack.
export interface RoomWorld {
  world: World;
  worldHash: number;
  // Where new characters appear around (the landing capsule).
  capsule: Point;
}

export function createRoomWorld(files: WorldFiles, capsule: Point): RoomWorld {
  const inside = (v: number) => Number.isFinite(v) && v >= 0 && v < WORLD_SIZE_M;
  if (!capsule || !inside(capsule.x) || !inside(capsule.z)) {
    throw new RoomError('bad_config', 'the capsule must be a point inside the world');
  }
  return {
    world: loadWorld(files),
    worldHash: worldHash(files.terrain, files.decks, files.nav),
    capsule: { x: capsule.x, z: capsule.z },
  };
}
