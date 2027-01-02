import { PerspectiveCamera } from 'three';
import {
  DEFAULT_DIST_M,
  DEFAULT_PITCH,
  applyLook,
  applyWheel,
  resolveCamera,
  targetOf,
  type Obstacles,
  type Orbit,
  type Vec3,
} from './camera';
import { CAMERA_FAR_M, CAMERA_NEAR_M, FOV_DEG } from './constants';
import { toScene } from './space';

export interface RigState {
  yaw: number;
  pitch: number;
  distance: number;
  position: Vec3;
  target: Vec3;
  pulledIn: boolean;
  lifted: boolean;
}

// The third-person camera over the Three.js camera: orbit state from the mouse, position from
// the pure functions of camera.ts.
export class CameraRig {
  readonly camera = new PerspectiveCamera(FOV_DEG, 1, CAMERA_NEAR_M, CAMERA_FAR_M);
  private orbit: Orbit = { yaw: 0, pitch: DEFAULT_PITCH, dist: DEFAULT_DIST_M };
  state: RigState | undefined;

  get yaw(): number {
    return this.orbit.yaw;
  }

  get pitch(): number {
    return this.orbit.pitch;
  }

  setYaw(yaw: number): void {
    this.orbit = { ...this.orbit, yaw };
  }

  look(movementX: number, movementY: number): void {
    this.orbit = applyLook(this.orbit, movementX, movementY);
  }

  zoom(deltaY: number): void {
    this.orbit = applyWheel(this.orbit, deltaY);
  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
  }

  // Follows the character at (x, z): looks at a point 1 m above its ground from behind.
  follow(x: number, z: number, obstacles: Obstacles): RigState {
    const target = targetOf(x, obstacles.groundAt(x, z), z);
    const resolved = resolveCamera(target, this.orbit, obstacles);
    toScene(resolved.position.x, resolved.position.y, resolved.position.z, this.camera.position);
    this.camera.lookAt(toScene(target.x, target.y, target.z));
    this.camera.updateMatrixWorld(true);
    this.state = {
      yaw: this.orbit.yaw,
      pitch: this.orbit.pitch,
      distance: resolved.distance,
      position: resolved.position,
      target,
      pulledIn: resolved.pulledIn,
      lifted: resolved.lifted,
    };
    return this.state;
  }
}
