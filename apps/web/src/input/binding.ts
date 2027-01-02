import { ActivityTracker } from '../net';
import { ACTIVITY_EVENTS, activityKind, intentFromKeys } from './intent';

// The browser side of the input module: the keys held now and the activity tracker of plan 5.5.
export class InputBinding {
  readonly tracker = new ActivityTracker();
  private readonly pressed = new Set<string>();
  private readonly unbind: (() => void)[] = [];

  constructor(target: Window & typeof globalThis) {
    for (const type of ACTIVITY_EVENTS) {
      const listener = (event: Event): void => {
        const kind = activityKind({
          type,
          pointerLocked: target.document.pointerLockElement !== null,
          movementX: (event as MouseEvent).movementX ?? 0,
          movementY: (event as MouseEvent).movementY ?? 0,
        });
        if (kind) this.tracker.note(kind);
        if (type === 'keydown') this.pressed.add((event as KeyboardEvent).code);
        if (type === 'keyup') this.pressed.delete((event as KeyboardEvent).code);
      };
      target.addEventListener(type, listener, { capture: true, passive: true });
      this.unbind.push(() => target.removeEventListener(type, listener, { capture: true }));
    }
    const clear = (): void => this.pressed.clear();
    target.addEventListener('blur', clear);
    this.unbind.push(() => target.removeEventListener('blur', clear));
  }

  intent(yawRad: number) {
    return intentFromKeys(this.pressed, yawRad);
  }

  releaseAll(): void {
    this.pressed.clear();
  }

  dispose(): void {
    for (const off of this.unbind) off();
    this.unbind.length = 0;
  }
}
