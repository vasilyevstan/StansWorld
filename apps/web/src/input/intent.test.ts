import { describe, expect, it } from 'vitest';
import { headingByte } from '../net';
import { InputBinding } from './binding';
import { ACTIVITY_EVENTS, activityKind, intentFromKeys, isGameKey } from './intent';

const keys = (...codes: string[]) => new Set(codes);
const near = (a: number, b: number) => expect(a).toBeCloseTo(b, 9);

describe('intentFromKeys', () => {
  it('moves along the camera: W forward, S back, D right, A left, at yaw 0 (+z is forward)', () => {
    expect(intentFromKeys(keys('KeyW'), 0)).toMatchObject({ dirX: 0, dirZ: 1 });
    expect(intentFromKeys(keys('KeyS'), 0)).toMatchObject({ dirX: 0, dirZ: -1 });
    expect(intentFromKeys(keys('KeyD'), 0)).toMatchObject({ dirX: 1, dirZ: 0 });
    expect(intentFromKeys(keys('KeyA'), 0)).toMatchObject({ dirX: -1, dirZ: 0 });
  });

  it('arrows do the same as the letters', () => {
    for (const [arrow, letter] of [
      ['ArrowUp', 'KeyW'],
      ['ArrowDown', 'KeyS'],
      ['ArrowLeft', 'KeyA'],
      ['ArrowRight', 'KeyD'],
    ]) {
      expect(intentFromKeys(keys(arrow), 0.7)).toEqual(intentFromKeys(keys(letter), 0.7));
    }
  });

  it('opposite keys cancel and nothing held is no direction', () => {
    expect(intentFromKeys(keys('KeyW', 'KeyS'), 0)).toMatchObject({ dirX: 0, dirZ: 0 });
    expect(intentFromKeys(keys('KeyA', 'KeyD'), 1.2)).toMatchObject({ dirX: 0, dirZ: 0 });
    expect(intentFromKeys(keys(), 0)).toEqual({ dirX: 0, dirZ: 0, run: false, jump: false });
  });

  it('is relative to the camera yaw: forward turns with it and agrees with the heading byte', () => {
    const quarter = Math.PI / 2;
    const f = intentFromKeys(keys('KeyW'), quarter);
    near(f.dirX, 1);
    near(f.dirZ, 0);
    const r = intentFromKeys(keys('KeyD'), quarter);
    near(r.dirX, 0);
    near(r.dirZ, -1);
    for (const yaw of [0, 0.3, 1, 2, 3.5, 5]) {
      const w = intentFromKeys(keys('KeyW'), yaw);
      expect(headingByte(w.dirX, w.dirZ)).toBe(headingByte(Math.sin(yaw), Math.cos(yaw)));
      const d = intentFromKeys(keys('KeyD'), yaw);
      expect(headingByte(d.dirX, d.dirZ)).toBe(
        headingByte(Math.sin(yaw + quarter), Math.cos(yaw + quarter)),
      );
    }
  });

  it('a diagonal is not faster by itself (the player normalises; both axes are set)', () => {
    const d = intentFromKeys(keys('KeyW', 'KeyD'), 0);
    expect(d.dirX).toBe(1);
    expect(d.dirZ).toBe(1);
  });

  it('Shift runs and Space jumps, and neither moves', () => {
    expect(intentFromKeys(keys('ShiftLeft'), 0)).toEqual({
      dirX: 0,
      dirZ: 0,
      run: true,
      jump: false,
    });
    expect(intentFromKeys(keys('ShiftRight', 'Space'), 0)).toMatchObject({ run: true, jump: true });
    expect(intentFromKeys(keys('KeyW'), 0)).toMatchObject({ run: false, jump: false });
  });
});

describe('isGameKey', () => {
  it('is true for the movement, run and jump keys only', () => {
    for (const code of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ShiftLeft', 'Space']) {
      expect(isGameKey(code)).toBe(true);
    }
    for (const code of ['Escape', 'Enter', 'KeyC', 'Tab', 'KeyQ'])
      expect(isGameKey(code)).toBe(false);
  });
});

describe('activityKind (plan 5.5)', () => {
  const base = { pointerLocked: false, movementX: 0, movementY: 0 };
  it('a key press or release, a mouse button, the wheel and touch are input', () => {
    expect(activityKind({ ...base, type: 'keydown' })).toBe('key');
    expect(activityKind({ ...base, type: 'keyup' })).toBe('key');
    expect(activityKind({ ...base, type: 'mousedown' })).toBe('mouseButton');
    expect(activityKind({ ...base, type: 'mouseup' })).toBe('mouseButton');
    expect(activityKind({ ...base, type: 'wheel' })).toBe('wheel');
    for (const type of ['touchstart', 'touchmove', 'touchend']) {
      expect(activityKind({ ...base, type })).toBe('touch');
    }
  });

  it('mouse-look is pointer movement while the pointer is locked; a plain mouse move is not', () => {
    const move = { ...base, type: 'mousemove' };
    expect(activityKind({ ...move, movementX: 3 })).toBeUndefined();
    expect(activityKind({ ...move, pointerLocked: true, movementX: 3 })).toBe('look');
    expect(activityKind({ ...move, pointerLocked: true, movementY: -2 })).toBe('look');
    expect(activityKind({ ...move, pointerLocked: true })).toBeUndefined();
  });

  it('nothing else is input: focus, clicks on their own, pointer moves, resize', () => {
    for (const type of ['click', 'focus', 'blur', 'pointermove', 'resize', 'scroll']) {
      expect(activityKind({ ...base, type })).toBeUndefined();
    }
  });

  it('every listened event type is one the mapping knows (and mousemove is the only conditional)', () => {
    for (const type of ACTIVITY_EVENTS) {
      const got = activityKind({ type, pointerLocked: true, movementX: 1, movementY: 1 });
      expect(got).toBeDefined();
    }
  });
});

// The listener list is checked against a literal list of plan 5.5, not against ACTIVITY_EVENTS:
// a type dropped from that constant must fail here.
describe('InputBinding notes real input on the window it is bound to', () => {
  function fakeWindow(pointerLocked = false) {
    const listeners = new Map<string, ((event: Event) => void)[]>();
    const target = {
      document: { pointerLockElement: pointerLocked ? {} : null },
      addEventListener: (type: string, listener: (event: Event) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
      removeEventListener: () => undefined,
    };
    const dispatch = (type: string, init: object = {}) => {
      for (const listener of listeners.get(type) ?? []) listener({ type, ...init } as Event);
    };
    return { target: target as unknown as Window & typeof globalThis, dispatch };
  }

  it.each([
    ['keydown', {}],
    ['keyup', {}],
    ['mousedown', {}],
    ['mouseup', {}],
    ['wheel', {}],
    ['touchstart', {}],
    ['touchmove', {}],
    ['touchend', {}],
  ])('%s counts as activity', (type, init) => {
    const { target, dispatch } = fakeWindow();
    const binding = new InputBinding(target);
    expect(binding.tracker.consumeInput()).toBe(false);
    dispatch(type, { code: 'KeyW', ...init });
    expect(binding.tracker.consumeInput()).toBe(true);
  });

  it('mouse-look (pointer movement while the pointer is locked) counts; plain movement does not', () => {
    const locked = fakeWindow(true);
    const lockedBinding = new InputBinding(locked.target);
    locked.dispatch('mousemove', { movementX: 4, movementY: 0 });
    expect(lockedBinding.tracker.consumeInput()).toBe(true);

    const free = fakeWindow(false);
    const freeBinding = new InputBinding(free.target);
    free.dispatch('mousemove', { movementX: 4, movementY: 0 });
    expect(freeBinding.tracker.consumeInput()).toBe(false);
  });

  it('what is not input does not: blur, focus, click, resize, scroll, pointermove', () => {
    const { target, dispatch } = fakeWindow();
    const binding = new InputBinding(target);
    for (const type of ['blur', 'focus', 'click', 'resize', 'scroll', 'pointermove']) {
      dispatch(type);
    }
    expect(binding.tracker.consumeInput()).toBe(false);
  });
});
