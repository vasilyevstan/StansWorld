import { describe, expect, it } from 'vitest';
import { fakeWebp } from '../testing';
import { checkWebp, matchesEtag, thumbEtag } from './thumb';

describe('checkWebp', () => {
  it('accepts a complete container up to 4 KB', () => {
    for (const chunk of ['VP8 ', 'VP8L', 'VP8X'])
      expect(checkWebp(fakeWebp(64, chunk))).toBeUndefined();
    expect(checkWebp(fakeWebp(4096))).toBeUndefined();
  });

  it('refuses anything over 4096 bytes', () => {
    expect(checkWebp(fakeWebp(4097))).toBe('too_large');
  });

  it('checks the magic bytes, the declared size and the first chunk', () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, ...new Array(60).fill(0)]);
    expect(checkWebp(png)).toBe('not_webp');
    expect(checkWebp(new Uint8Array(0))).toBe('not_webp');
    expect(checkWebp(fakeWebp(19))).toBe('not_webp');
    const noWebp = fakeWebp();
    noWebp.set(Buffer.from('WEBX'), 8);
    expect(checkWebp(noWebp)).toBe('not_webp');
    const trailing = new Uint8Array(65);
    trailing.set(fakeWebp(64));
    expect(checkWebp(trailing)).toBe('not_webp');
    expect(checkWebp(fakeWebp(64, 'JUNK'))).toBe('not_webp');
  });
});

describe('etag', () => {
  it('changes with the revision and the content', () => {
    const a = fakeWebp(64);
    expect(thumbEtag(1, a)).not.toBe(thumbEtag(2, a));
    expect(thumbEtag(1, a)).not.toBe(thumbEtag(1, fakeWebp(66)));
    expect(matchesEtag(`W/${thumbEtag(1, a)}, "x"`, thumbEtag(1, a))).toBe(true);
    expect(matchesEtag('"x"', thumbEtag(1, a))).toBe(false);
    expect(matchesEtag(undefined, thumbEtag(1, a))).toBe(false);
  });
});
