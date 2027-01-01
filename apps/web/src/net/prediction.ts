import { Motion, quantise } from '@stansworld/protocol';
import {
  MOTION_SPEED_MPS,
  MoveValidator,
  Nav,
  PATH_SAMPLE_M,
  groundY,
  isWalkable,
  navAt,
  type World,
} from '@stansworld/world';

export interface MoveIntent {
  // Desired direction on the ground plane; it need not be normalised.
  dirX: number;
  dirZ: number;
  run: boolean;
  jump: boolean;
}

export const JUMP_DURATION_S = 0.6;
// One step is at most one path sample at run speed (5 m/s).
const MAX_STEP_S = PATH_SAMPLE_M / 5;

// Heading byte of a direction: a full turn is 256 steps, 0 looks along +z, 64 along +x.
export function headingByte(dirX: number, dirZ: number): number {
  const turn = Math.atan2(dirX, dirZ) / (2 * Math.PI);
  return ((Math.round(turn * 256) % 256) + 256) % 256;
}

// The player's own prediction, built from the functions the server validates with: the walkable
// test, the ground height and the reference speeds of each motion. It never outruns the speed of
// its motion state, so an honest player is never corrected.
export class LocalPlayer {
  x = 0;
  z = 0;
  heading = 0;
  state: number = Motion.idle;
  private jumpLeftS = 0;
  private jumpSpeed = 0;
  // The last pose sent to the server (quantised steps); undefined until the session hands it over.
  anchor: { x: number; z: number } | undefined;

  constructor(private readonly world: World) {}

  anchorAt(x: number, z: number): void {
    this.anchor = { x, z };
  }

  get y(): number {
    return groundY(this.world, this.x, this.z);
  }

  reset(x: number, z: number, heading: number): void {
    this.x = x;
    this.z = z;
    this.heading = heading;
    this.state = Motion.idle;
    this.jumpLeftS = 0;
    this.jumpSpeed = 0;
    this.anchor = undefined;
    try {
      this.anchor = { x: quantise(x), z: quantise(z) };
    } catch {
      // a pose outside the world is never sent either
    }
  }

  step(dtSec: number, intent: MoveIntent): void {
    if (!(dtSec > 0)) return;
    const len = Math.hypot(intent.dirX, intent.dirZ);
    const moving = len > 1e-6;
    if (moving) this.heading = headingByte(intent.dirX, intent.dirZ);

    if (this.jumpLeftS > 0) {
      this.jumpLeftS = Math.max(0, this.jumpLeftS - dtSec);
      this.advance(
        moving ? intent.dirX / len : 0,
        moving ? intent.dirZ / len : 0,
        this.jumpSpeed,
        dtSec,
      );
      this.state = this.jumpLeftS > 0 ? Motion.jump : this.groundState(moving, intent.run);
      return;
    }

    const wading = navAt(this.world.nav, this.x, this.z) === Nav.wade;
    if (intent.jump && !wading) {
      this.jumpLeftS = JUMP_DURATION_S;
      this.jumpSpeed = moving ? MOTION_SPEED_MPS[intent.run ? Motion.run : Motion.walk] : 0;
      this.state = Motion.jump;
      return;
    }
    const state = this.groundState(moving, intent.run);
    if (moving) this.advance(intent.dirX / len, intent.dirZ / len, MOTION_SPEED_MPS[state], dtSec);
    this.state = this.groundState(moving, intent.run);
  }

  private groundState(moving: boolean, run: boolean): number {
    if (!moving) return Motion.idle;
    if (navAt(this.world.nav, this.x, this.z) === Nav.wade) return Motion.wade;
    return run ? Motion.run : Motion.walk;
  }

  // Moves in the direction in steps of at most MAX_STEP_S (one path sample at run speed), each
  // checked on its own, sliding along an obstacle on one axis when the straight step is blocked;
  // stays put when neither is walkable. A long frame cannot tunnel through a wall the server's
  // path check would refuse.
  private advance(ux: number, uz: number, speed: number, dtSec: number): void {
    const steps = Math.max(1, Math.ceil(dtSec / MAX_STEP_S - 1e-9));
    const sub = dtSec / steps;
    for (let i = 0; i < steps; i++) this.advanceStep(ux, uz, speed, sub);
  }

  private advanceStep(ux: number, uz: number, speed: number, dtSec: number): void {
    const dx = ux * speed * dtSec;
    const dz = uz * speed * dtSec;
    if (this.canStand(this.x + dx, this.z + dz)) {
      this.x += dx;
      this.z += dz;
    } else if (dx !== 0 && this.canStand(this.x + dx, this.z)) {
      this.x += dx;
    } else if (dz !== 0 && this.canStand(this.x, this.z + dz)) {
      this.z += dz;
    }
  }

  // Walkable, and the straight line from the last pose sent is one the server's path check
  // accepts: the server validates that chord, not the route taken.
  private canStand(x: number, z: number): boolean {
    if (!isWalkable(this.world, x, z)) return false;
    const anchor = this.anchor;
    if (!anchor) return true;
    // A fresh validator with a full bucket judges only the path (a blocked path is reported as
    // blocked even when the distance is over budget as well).
    const judge = new MoveValidator(this.world, { x: anchor.x, z: anchor.z, heading: 0 }, 0);
    const decision = judge.move(
      { x: quantise(x), z: quantise(z), heading: 0, state: Motion.run },
      10_000,
    );
    return !(decision.kind === 'correct' && decision.reason === 'blocked');
  }
}
