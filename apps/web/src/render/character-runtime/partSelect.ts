import { CharacterRuntimeError } from './errors';

// The parts to draw, in the pack's own order with repeats dropped; every part when none are chosen.
export function selectParts(all: readonly string[], wanted?: readonly string[]): string[] {
  if (!wanted) return [...all];
  const known = new Set(all);
  for (const name of wanted) {
    if (!known.has(name))
      throw new CharacterRuntimeError('unknown-part', `the pack has no part "${name}"`);
  }
  const chosen = new Set(wanted);
  return all.filter((part) => chosen.has(part));
}

// The same for every order and every repeat of one selection; the key of a merged geometry.
export function selectionKey(all: readonly string[], wanted?: readonly string[]): string {
  return selectParts(all, wanted).join('|');
}
