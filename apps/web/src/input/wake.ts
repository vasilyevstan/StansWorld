// Whether a key press retries Busy, Full and Asleep. A text field keeps its keys; a focused button
// or link keeps only the keys that activate it or move the focus, so any other key still retries.
const BUTTON_OWN = new Set(['Enter', 'NumpadEnter', 'Space', 'Tab']);

export function wakesOnKey(tagName: string | undefined, code: string): boolean {
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') return false;
  if (tagName === 'BUTTON' || tagName === 'A') return !BUTTON_OWN.has(code);
  return true;
}
