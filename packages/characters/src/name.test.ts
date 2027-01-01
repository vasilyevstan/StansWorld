import { describe, expect, it } from 'vitest';
import { validateName } from './index';

const problem = (raw: string) => {
  const result = validateName(raw);
  return result.ok ? 'ok' : result.problem;
};

describe('validateName', () => {
  it('accepts ordinary names and returns the trimmed, NFKC-normalised form', () => {
    expect(validateName('  Stan  ')).toEqual({ ok: true, name: 'Stan' });
    expect(validateName("Anna-Lee O'Brien")).toEqual({ ok: true, name: "Anna-Lee O'Brien" });
    expect(validateName('Zoe\u0308')).toEqual({ ok: true, name: 'Zo\u00eb' });
    expect(validateName('\uff33\uff54\uff41\uff4e')).toEqual({ ok: true, name: 'Stan' });
  });

  it('rejects control, format and default-ignorable code points, and stray marks', () => {
    for (const bad of [
      'A\u034F',
      'A\ufe0F',
      'A\u200bB',
      'A\u200dB',
      'A\u200eB',
      'A\u202eB',
      'A\u2060B',
      'A\u0007B',
      'A\u3164B',
    ]) {
      expect(problem(bad), JSON.stringify(bad)).toBe('characters');
    }
    expect(problem('\u0308ab')).toBe('characters');
    expect(problem('\u0308b')).toBe('characters');
    expect(problem('Zoe\u0308')).toBe('ok');
    expect(problem('Jose\u0301 ')).toBe('ok');
  });

  it('counts code points: 2 to 16', () => {
    expect(problem('a')).toBe('length');
    expect(problem('ab')).toBe('ok');
    expect(problem('a'.repeat(16))).toBe('ok');
    expect(problem('a'.repeat(17))).toBe('length');
  });

  it('also caps the UTF-8 size at 32 bytes', () => {
    expect(problem('\u00e9'.repeat(16))).toBe('ok');
    expect(problem('\u5b57'.repeat(10))).toBe('ok');
    expect(problem('\u5b57'.repeat(11))).toBe('bytes');
    expect(problem('\u00e9'.repeat(15) + '\u5b57')).toBe('bytes');
  });

  it('refuses characters outside letters, digits, space, hyphen and apostrophe', () => {
    for (const bad of ['Stan_1', 'Stan\u{1f600}', 'ab\u200bcd', '--', "''", '\u0301ab', 'a\tb']) {
      expect(problem(bad)).toBe('characters');
    }
  });

  it('refuses repeated spaces instead of silently collapsing them', () => {
    expect(problem('Anna  Lee')).toBe('spaces');
  });
});
