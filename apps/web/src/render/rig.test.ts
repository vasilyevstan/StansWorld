import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { CameraRig } from './rig';
import { fromScene, toScene } from './space';

const open = { props: [], groundAt: () => 2 };

// The camera as the renderer has it: where a world point lands, in normalised device coordinates.
const ndc = (rig: CameraRig, x: number, y: number, z: number): Vector3 =>
  toScene(x, y, z).project(rig.camera);

describe('the camera rig', () => {
  it('has the brief lens: 60 degrees, 0.1 m to 360 m, and the aspect of the canvas', () => {
    const rig = new CameraRig();
    rig.resize(1280, 720);
    expect(rig.camera.fov).toBe(60);
    expect(rig.camera.near).toBe(0.1);
    expect(rig.camera.far).toBe(360);
    expect(rig.camera.aspect).toBeCloseTo(16 / 9, 9);
    rig.resize(720, 1280);
    expect(rig.camera.aspect).toBeCloseTo(9 / 16, 9);
  });

  it('looks at the target, 1 m above the ground of the character', () => {
    const rig = new CameraRig();
    rig.resize(1280, 720);
    rig.follow(100, 300, open);
    const at = ndc(rig, 100, 3, 300);
    expect(at.x).toBeCloseTo(0, 6);
    expect(at.y).toBeCloseTo(0, 6);
  });

  it('is behind the character at yaw 0, on the -z side of the world, and above it', () => {
    const rig = new CameraRig();
    rig.follow(100, 300, open);
    const eye = fromScene(rig.camera.position);
    expect(eye.x).toBeCloseTo(100, 9);
    expect(eye.z).toBeCloseTo(300 - Math.cos(0.35) * 5, 6);
    expect(eye.y).toBeCloseTo(3 + Math.sin(0.35) * 5, 6);
  });

  it('turns with setYaw: at a quarter turn the camera is at -x of the character', () => {
    const rig = new CameraRig();
    rig.setYaw(Math.PI / 2);
    expect(rig.yaw).toBe(Math.PI / 2);
    rig.follow(100, 300, open);
    const eye = fromScene(rig.camera.position);
    expect(eye.x).toBeCloseTo(100 - Math.cos(0.35) * 5, 6);
    expect(eye.z).toBeCloseTo(300, 6);
  });

  it('forwards the mouse: a positive movementX turns towards +x, a positive movementY raises the pitch', () => {
    const rig = new CameraRig();
    const pitch = rig.pitch;
    rig.look(200, 0);
    expect(rig.yaw).toBeCloseTo(0.5, 9);
    expect(rig.pitch).toBe(pitch);
    rig.look(0, 100);
    expect(rig.yaw).toBeCloseTo(0.5, 9);
    expect(rig.pitch).toBeCloseTo(pitch + 0.25, 9);
  });

  it('forwards the wheel: rolling away zooms out', () => {
    const rig = new CameraRig();
    const near = rig.follow(100, 300, open).distance;
    rig.zoom(200);
    const far = rig.follow(100, 300, open).distance;
    expect(far).toBeGreaterThan(near + 0.5);
    rig.zoom(-1e6);
    expect(rig.follow(100, 300, open).distance).toBeCloseTo(2, 6);
  });
});
