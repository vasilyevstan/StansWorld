import { PerspectiveCamera, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { forwardOf, fromScene, headingToYaw, modelYawOf, toScene } from './space';

// A real camera at a world point looking along a world direction, as the rig sets it up.
function cameraAt(
  x: number,
  y: number,
  z: number,
  lookX: number,
  lookY: number,
  lookZ: number,
): PerspectiveCamera {
  const camera = new PerspectiveCamera(60, 1.6, 0.1, 360);
  toScene(x, y, z, camera.position);
  camera.lookAt(toScene(lookX, lookY, lookZ));
  camera.updateMatrixWorld(true);
  return camera;
}

const ndc = (camera: PerspectiveCamera, x: number, y: number, z: number): Vector3 =>
  toScene(x, y, z).project(camera);

describe('the world-to-scene mapping', () => {
  it('round-trips a point', () => {
    const p = fromScene(toScene(3, 4, -5));
    expect(p).toEqual({ x: 3, y: 4, z: -5 });
  });

  it('puts +x on the right of a camera that looks along +z', () => {
    const camera = cameraAt(100, 3, 100, 100, 3, 110);
    const right = ndc(camera, 104, 3, 120);
    const left = ndc(camera, 96, 3, 120);
    expect(right.x).toBeGreaterThan(0.05);
    expect(left.x).toBeLessThan(-0.05);
    expect(right.z).toBeLessThan(1);
  });

  it('puts a point behind the camera outside the depth range', () => {
    const camera = cameraAt(100, 3, 100, 100, 3, 110);
    expect(ndc(camera, 100, 3, 90).z).toBeGreaterThan(1);
  });

  it('puts +x in front of a camera that looks along +x, and a point at +z on its left', () => {
    const camera = cameraAt(100, 3, 100, 110, 3, 100);
    const ahead = ndc(camera, 120, 3, 100);
    const north = ndc(camera, 120, 3, 104);
    expect(Math.abs(ahead.x)).toBeLessThan(1e-6);
    expect(north.x).toBeLessThan(-0.05);
  });

  it('puts higher points higher on the screen', () => {
    const camera = cameraAt(100, 3, 100, 100, 3, 110);
    expect(ndc(camera, 100, 5, 120).y).toBeGreaterThan(ndc(camera, 100, 3, 120).y);
  });
});

describe('headings', () => {
  it('reads 256 steps a turn, 0 along +z and 64 along +x', () => {
    expect(headingToYaw(64)).toBeCloseTo(Math.PI / 2, 12);
    const east = forwardOf(headingToYaw(64));
    expect(east.x).toBeCloseTo(1, 12);
    expect(east.z).toBeCloseTo(0, 12);
    const north = forwardOf(headingToYaw(0));
    expect(north.z).toBeCloseTo(1, 12);
  });

  it('turns a model facing scene -z to the world direction of the yaw', () => {
    for (const yaw of [0, 0.7, Math.PI / 2, 2.5, -1.2, Math.PI]) {
      const front = new Vector3(0, 0, -1).applyAxisAngle(new Vector3(0, 1, 0), modelYawOf(yaw));
      const world = fromScene(front);
      const f = forwardOf(yaw);
      expect(world.x).toBeCloseTo(f.x, 9);
      expect(world.z).toBeCloseTo(f.z, 9);
    }
  });
});
