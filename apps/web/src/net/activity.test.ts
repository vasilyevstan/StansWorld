import { describe, expect, it } from 'vitest';
import { ActivityTracker, type InputKind } from './activity';

describe('ActivityTracker', () => {
  it('reports real input once and then resets', () => {
    const tracker = new ActivityTracker();
    expect(tracker.consumeInput()).toBe(false);
    tracker.note('key');
    expect(tracker.consumeInput()).toBe(true);
    expect(tracker.consumeInput()).toBe(false);
  });

  it.each(['key', 'mouseButton', 'wheel', 'touch', 'look'] as const)(
    'counts %s as input',
    (kind) => {
      const tracker = new ActivityTracker();
      tracker.note(kind);
      expect(tracker.consumeInput()).toBe(true);
    },
  );

  it('has no input kind for an open wardrobe or anything else', () => {
    const tracker = new ActivityTracker();
    expect(() => tracker.note('wardrobe' as InputKind)).toThrow(RangeError);
    expect(tracker.consumeInput()).toBe(false);
  });
});
