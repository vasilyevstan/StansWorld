import type { ActivitySource } from './ports';

// The real input that counts as activity (plan 5.5): a key press or release, a mouse button, wheel
// or touch, and mouse-look. An open but untouched wardrobe is not input, so there is no such kind.
export type InputKind = 'key' | 'mouseButton' | 'wheel' | 'touch' | 'look';

const KINDS: readonly string[] = ['key', 'mouseButton', 'wheel', 'touch', 'look'];

export class ActivityTracker implements ActivitySource {
  private seen = false;

  note(kind: InputKind): void {
    if (!KINDS.includes(kind)) throw new RangeError(`${String(kind)} is not real input`);
    this.seen = true;
  }

  consumeInput(): boolean {
    const was = this.seen;
    this.seen = false;
    return was;
  }
}
