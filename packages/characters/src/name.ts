export const NAME_MIN_CODE_POINTS = 2;
export const NAME_MAX_CODE_POINTS = 16;
export const NAME_MAX_BYTES = 32;

export type NameProblem = 'length' | 'characters' | 'spaces' | 'bytes';
export type NameResult = { ok: true; name: string } | { ok: false; problem: NameProblem };

// Control, format and default-ignorable code points (zero-width, bidi marks, joiners, variation
// selectors) are refused after NFKC; some of them are marks and would pass the shape below.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
// A letter or digit first, then letters, digits, spaces, hyphens and apostrophes;
// combining marks are allowed only directly after a letter, digit or mark.
const NAME_SHAPE = /^[\p{L}\p{Nd}]\p{M}*(?:[\p{L}\p{Nd}]\p{M}*|[ '-])*$/u;
const encoder = new TextEncoder();

export function validateName(raw: string): NameResult {
  const name = raw.normalize('NFKC').trim();
  const codePoints = [...name].length;
  if (codePoints < NAME_MIN_CODE_POINTS || codePoints > NAME_MAX_CODE_POINTS) {
    return { ok: false, problem: 'length' };
  }
  if (INVISIBLE.test(name) || !NAME_SHAPE.test(name)) return { ok: false, problem: 'characters' };
  if (name.includes('  ')) return { ok: false, problem: 'spaces' };
  if (encoder.encode(name).length > NAME_MAX_BYTES) return { ok: false, problem: 'bytes' };
  return { ok: true, name };
}
