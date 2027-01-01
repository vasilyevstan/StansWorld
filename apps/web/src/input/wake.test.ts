import { describe, expect, it } from 'vitest';
import { wakesOnKey } from './wake';

describe('wakesOnKey (Busy, Full and Asleep retry on a key press, plan 8.1)', () => {
  it('a text field never retries: the key is for the text', () => {
    for (const tag of ['INPUT', 'TEXTAREA', 'SELECT']) {
      expect(wakesOnKey(tag, 'KeyW'), tag).toBe(false);
      expect(wakesOnKey(tag, 'Enter'), tag).toBe(false);
    }
  });

  it('a focused button or link ignores only the keys that activate it or move the focus', () => {
    for (const tag of ['BUTTON', 'A']) {
      for (const code of ['Enter', 'NumpadEnter', 'Space', 'Tab']) {
        expect(wakesOnKey(tag, code), `${tag} ${code}`).toBe(false);
      }
      expect(wakesOnKey(tag, 'KeyW'), tag).toBe(true);
      expect(wakesOnKey(tag, 'ArrowUp'), tag).toBe(true);
    }
  });

  it('anywhere else every key retries', () => {
    expect(wakesOnKey('BODY', 'KeyW')).toBe(true);
    expect(wakesOnKey('BODY', 'Enter')).toBe(true);
    expect(wakesOnKey('DIV', 'Space')).toBe(true);
    expect(wakesOnKey(undefined, 'KeyQ')).toBe(true);
  });
});
