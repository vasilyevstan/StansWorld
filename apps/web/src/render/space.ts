import { Vector3 } from 'three';

// The one mapping between the world and the scene. The world is x east, y up, z north, which is a
// left-handed frame (looking along +z with y up, +x is on the right). Three.js is right-handed
// and its camera looks along -z, so the scene is (x, y, -z): looking along world +z is looking
// along scene -z, and world +x stays on the right of the screen. Geometry is generated in scene
// coordinates (through `toScene`), so its winding is the outward one of the scene.
export function toScene(x: number, y: number, z: number, out = new Vector3()): Vector3 {
  return out.set(x, y, -z);
}

export function fromScene(v: { x: number; y: number; z: number }): {
  x: number;
  y: number;
  z: number;
} {
  return { x: v.x, y: v.y, z: -v.z };
}

// A wire heading (256 steps a turn; 0 looks along +z, 64 along +x) as a yaw in radians.
export function headingToYaw(steps: number): number {
  return (steps / 256) * 2 * Math.PI;
}

// The ground direction a yaw looks along, in world x and z: a positive yaw turns towards +x.
export function forwardOf(yaw: number): { x: number; z: number } {
  return { x: Math.sin(yaw), z: Math.cos(yaw) };
}

// The rotation about the scene's up axis that turns a model built facing scene -z (its front) to
// face the given yaw.
export function modelYawOf(yaw: number): number {
  return -yaw;
}
