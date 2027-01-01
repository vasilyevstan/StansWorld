import { DEFAULT_BLOCKLIST } from './blocklist';
import { validateName, type NameProblem, type NameResult } from './name';

// Lookalikes and leetspeak, applied after NFKC, lower-casing and accent stripping.
const CONFUSABLES: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '8': 'b',
  '9': 'g',
  '@': 'a',
  $: 's',
  '!': 'i',
  '|': 'i',
  '\u00df': 'ss',
  '\u0131': 'i',
  '\u00f8': 'o',
  '\u0111': 'd',
  '\u0142': 'l',
  '\u00e6': 'ae',
  '\u0153': 'oe',
  '\u0127': 'h',
  '\u0167': 't',
  // Cyrillic
  '\u0430': 'a',
  '\u0432': 'b',
  '\u0435': 'e',
  '\u0456': 'i',
  '\u0458': 'j',
  '\u043a': 'k',
  '\u043c': 'm',
  '\u043d': 'h',
  '\u043e': 'o',
  '\u0440': 'p',
  '\u0441': 'c',
  '\u0442': 't',
  '\u0443': 'y',
  '\u0445': 'x',
  '\u0455': 's',
  '\u0501': 'd',
  '\u04cf': 'l',
  // Greek
  '\u03b1': 'a',
  '\u03b2': 'b',
  '\u03b5': 'e',
  '\u03b7': 'n',
  '\u03b9': 'i',
  '\u03ba': 'k',
  '\u03bd': 'v',
  '\u03bf': 'o',
  '\u03c1': 'p',
  '\u03c4': 't',
  '\u03c5': 'u',
  '\u03c7': 'x',
};

// The comparison form keeps every Unicode letter and digit (so non-Latin blocklist entries work),
// maps lookalikes onto a Latin skeleton, drops separators and punctuation, collapses repeats.
export function foldName(raw: string): string {
  const mapped = [...raw.normalize('NFKC').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')]
    .map((ch) => CONFUSABLES[ch] ?? ch)
    .join('');
  return mapped.replace(/[^\p{L}\p{N}]/gu, '').replace(/(.)\1+/gu, '$1');
}

export type NameFilterProblem = NameProblem | 'blocked';
export type NameFilterResult =
  { ok: true; name: string } | { ok: false; problem: NameFilterProblem };

export interface NameFilter {
  // True when the folded name contains a folded blocklist word.
  isBlocked(name: string): boolean;
  // validateName's syntax rules first, then the blocklist.
  validate(raw: string): NameFilterResult;
}

export function createNameFilter(words: readonly string[] = DEFAULT_BLOCKLIST): NameFilter {
  const folded = [...new Set(words.map(foldName).filter((word) => word !== ''))];
  const isBlocked = (name: string) => {
    const form = foldName(name);
    return folded.some((word) => form.includes(word));
  };
  return {
    isBlocked,
    validate(raw) {
      const result: NameResult = validateName(raw);
      if (!result.ok) return result;
      return isBlocked(result.name) ? { ok: false, problem: 'blocked' } : result;
    },
  };
}
