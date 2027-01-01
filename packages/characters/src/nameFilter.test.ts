import { describe, expect, it } from 'vitest';
import { DEFAULT_BLOCKLIST, createNameFilter, foldName } from './index';

const filter = createNameFilter();
const problem = (raw: string) => {
  const result = filter.validate(raw);
  return result.ok ? 'ok' : result.problem;
};

describe('foldName', () => {
  it('folds case, width, accents, lookalikes, leetspeak, separators and repeats', () => {
    expect(foldName('ADMIN')).toBe('admin');
    expect(foldName('\uff21\uff44\uff4d\uff49\uff4e')).toBe('admin');
    expect(foldName('\u00c0dm\u00ed\u00f1')).toBe('admin');
    expect(foldName('\u0430dm\u0456n')).toBe('admin');
    expect(foldName('@dm1n')).toBe('admin');
    expect(foldName("a-d_m.i n'")).toBe('admin');
    expect(foldName('aaadddmmmiiinnn')).toBe('admin');
  });
});

describe('createNameFilter', () => {
  it('passes clean names, returning the canonical form', () => {
    expect(filter.validate('  Stan  ')).toEqual({ ok: true, name: 'Stan' });
    expect(filter.validate("Anna-Lee O'Brien")).toEqual({ ok: true, name: "Anna-Lee O'Brien" });
    expect(filter.isBlocked('Nova')).toBe(false);
  });

  it('blocks the default impersonation words and profanities', () => {
    for (const word of DEFAULT_BLOCKLIST) {
      expect(problem(word), word).toBe('blocked');
      expect(problem(word.toUpperCase()), word).toBe('blocked');
    }
  });

  it('blocks by folding: case, homoglyphs, leetspeak, separators, repeats, containment', () => {
    for (const name of [
      'AdMiN',
      '\u0430dmin',
      'Adm1n',
      '4DM1N',
      'm0d3rat0r',
      'a-d-m-i-n',
      'a d m i n',
      'aaddmmiinn',
      'TheOfficial',
      'Sys7em',
      'sh1t',
      'Sh\u00edt',
      '\uff53\uff48\uff49\uff54',
      'f-u-c-k',
    ]) {
      expect(problem(name), name).toBe('blocked');
    }
  });

  it('keeps non-Latin letters in the fold and maps Latin-extended lookalikes', () => {
    expect(foldName('\u05e9\u05dc\u05d5\u05dd')).toBe('\u05e9\u05dc\u05d5\u05dd');
    expect(foldName('adm\u0131n')).toBe('admin');
    expect(foldName('\u00f8\u0111\u0142\u00df')).toBe('odls');
    expect(problem('adm\u0131n')).toBe('blocked');
    expect(problem('\u0391dm\u03b9n')).toBe('blocked');
  });

  it('blocks Hebrew and Cyrillic entries, including their own lookalikes', () => {
    const custom = createNameFilter(['\u05e9\u05dc\u05d5\u05dd', '\u0430\u0434\u043c\u0438\u043d']);
    expect(custom.isBlocked('x\u05e9\u05dc\u05d5\u05dd')).toBe(true);
    expect(custom.isBlocked('\u0410\u0414\u041c\u0418\u041d')).toBe(true);
    expect(custom.isBlocked('\u05e9\u05dc')).toBe(false);
    expect(custom.isBlocked('admin')).toBe(false);
  });

  it('applies the syntax rules first, so their problems win', () => {
    expect(problem('a')).toBe('length');
    expect(problem('adm_in')).toBe('characters');
    expect(problem('a'.repeat(17))).toBe('length');
  });

  it('takes a custom list, ignores empty entries and folds the words too', () => {
    const custom = createNameFilter(['Bad W0rd', '', '--']);
    expect(custom.isBlocked('badword')).toBe(true);
    expect(custom.isBlocked('Stan')).toBe(false);
    expect(custom.isBlocked('admin')).toBe(false);
    expect(createNameFilter([]).validate('admin')).toEqual({ ok: true, name: 'admin' });
  });
});
