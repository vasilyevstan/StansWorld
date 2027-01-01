import type { InputKind, MoveIntent } from '../net';

// Keys to a MoveIntent relative to the camera. Yaw is a heading in radians: yaw 0 looks along +z
// and a positive yaw turns towards +x (the wire's heading: 64 of 256 steps is +x). Forward is the
// direction the camera looks along, right is a quarter turn of heading further. M2b-1c sets the
// real camera yaw and settles the handedness with the scene.
const FORWARD = ['KeyW', 'ArrowUp'];
const BACK = ['KeyS', 'ArrowDown'];
const LEFT = ['KeyA', 'ArrowLeft'];
const RIGHT = ['KeyD', 'ArrowRight'];
const RUN = ['ShiftLeft', 'ShiftRight'];
const JUMP = ['Space'];

const held = (pressed: ReadonlySet<string>, codes: readonly string[]): number =>
  codes.some((code) => pressed.has(code)) ? 1 : 0;

export function intentFromKeys(pressed: ReadonlySet<string>, yawRad: number): MoveIntent {
  const forward = held(pressed, FORWARD) - held(pressed, BACK);
  const right = held(pressed, RIGHT) - held(pressed, LEFT);
  const sin = Math.sin(yawRad);
  const cos = Math.cos(yawRad);
  return {
    dirX: forward * sin + right * cos,
    dirZ: forward * cos - right * sin,
    run: held(pressed, RUN) === 1,
    jump: held(pressed, JUMP) === 1,
  };
}

// Keys that the game uses; a page must not scroll on them while playing.
export function isGameKey(code: string): boolean {
  return [FORWARD, BACK, LEFT, RIGHT, RUN, JUMP].some((codes) => codes.includes(code));
}

export interface InputEventInfo {
  type: string;
  pointerLocked: boolean;
  movementX: number;
  movementY: number;
}

// What counts as activity (plan 5.5): a key press or release, a mouse button, the wheel, touch, and
// mouse-look, which is pointer movement while the pointer is locked to orbit the camera. Plain
// pointer movement over the page is not input, and neither is an open, untouched wardrobe.
export function activityKind(event: InputEventInfo): InputKind | undefined {
  switch (event.type) {
    case 'keydown':
    case 'keyup':
      return 'key';
    case 'mousedown':
    case 'mouseup':
      return 'mouseButton';
    case 'wheel':
      return 'wheel';
    case 'touchstart':
    case 'touchmove':
    case 'touchend':
      return 'touch';
    case 'mousemove':
      return event.pointerLocked && (event.movementX !== 0 || event.movementY !== 0)
        ? 'look'
        : undefined;
    default:
      return undefined;
  }
}

export const ACTIVITY_EVENTS = [
  'keydown',
  'keyup',
  'mousedown',
  'mouseup',
  'wheel',
  'touchstart',
  'touchmove',
  'touchend',
  'mousemove',
] as const;
