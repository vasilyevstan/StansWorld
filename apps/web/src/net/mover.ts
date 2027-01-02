import { MOTION_MAX, quantise, type ClientMessage } from '@stansworld/protocol';
import { MOVE_INTERVAL_MS } from './constants';

export interface MovePose {
  // Metres.
  x: number;
  z: number;
  // Heading byte.
  heading: number;
  // Motion value 0..6.
  state: number;
}

type Move = Extract<ClientMessage, { type: 'MOVE' }>;

// Decides when a MOVE goes out: at most one per MOVE_INTERVAL_MS (10 Hz), and only when the
// quantised position, heading or state differs from the last MOVE sent. The state byte is the
// motion value alone (bits 3 to 7 stay zero) and y is never sent.
export class MoveSender {
  private last: Omit<Move, 'type'> | undefined;
  private lastAtMs = -Infinity;

  // A new session (WELCOME): nothing is owed to the server; the spawn is its authority.
  reset(spawn: { x: number; z: number; heading: number }, state = 0): void {
    this.last = { x: spawn.x, z: spawn.z, heading: spawn.heading, state };
    this.lastAtMs = -Infinity;
  }

  // Quantised MOVE for the pose if one is due, else undefined (unchanged, or still inside the
  // interval: the change stays pending and goes out on the first call after the interval).
  next(pose: MovePose, nowMs: number): Move | undefined {
    if (!Number.isInteger(pose.state) || pose.state < 0 || pose.state > MOTION_MAX) {
      throw new RangeError(`state ${pose.state} is not a motion value`);
    }
    const heading = ((Math.round(pose.heading) % 256) + 256) % 256;
    const move: Move = {
      type: 'MOVE',
      x: quantise(pose.x),
      z: quantise(pose.z),
      heading,
      state: pose.state,
    };
    const last = this.last;
    if (
      last &&
      last.x === move.x &&
      last.z === move.z &&
      last.heading === move.heading &&
      last.state === move.state
    ) {
      return undefined;
    }
    if (nowMs - this.lastAtMs < MOVE_INTERVAL_MS) return undefined;
    this.last = { x: move.x, z: move.z, heading: move.heading, state: move.state };
    this.lastAtMs = nowMs;
    return move;
  }

  // After CORRECT the server holds MOVEs until one lands within 1 m of its authority. The pose was
  // reset to the corrected position by the caller; this drops whatever was pending and returns the
  // MOVE for the corrected position at once, even when standing still and inside the interval.
  afterCorrect(corrected: { x: number; z: number; heading: number }, nowMs: number): Move {
    const move: Move = {
      type: 'MOVE',
      x: corrected.x,
      z: corrected.z,
      heading: corrected.heading,
      state: 0,
    };
    this.last = { x: move.x, z: move.z, heading: move.heading, state: move.state };
    this.lastAtMs = nowMs;
    return move;
  }
}
