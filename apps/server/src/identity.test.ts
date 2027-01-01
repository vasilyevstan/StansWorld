import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  hashToken,
  identityCookie,
  isOriginAllowed,
  issueToken,
  normaliseOrigins,
  readIdentityToken,
} from './identity';

describe('identity tokens', () => {
  it('issues 128-bit base64url tokens that differ each time', () => {
    const a = issueToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(Buffer.from(a, 'base64url')).toHaveLength(16);
    expect(issueToken()).not.toBe(a);
  });

  it('stores only a SHA-256 of the token bytes', () => {
    const token = issueToken();
    const hash = hashToken(token)!;
    expect(hash).toHaveLength(32);
    expect(
      Buffer.from(hash).equals(
        createHash('sha256').update(Buffer.from(token, 'base64url')).digest(),
      ),
    ).toBe(true);
    expect(Buffer.from(hash).toString('base64url')).not.toContain(token);
  });

  it('rejects tokens of the wrong length, alphabet or spelling', () => {
    for (const bad of [
      '',
      'short',
      'A'.repeat(21),
      'A'.repeat(23),
      `${'A'.repeat(21)}!`,
      `${'A'.repeat(21)}B`,
    ]) {
      expect(hashToken(bad)).toBeUndefined();
    }
    expect(hashToken('A'.repeat(22))).toBeDefined();
  });

  it('builds the cookie with the required flags', () => {
    expect(identityCookie('abc')).toBe(
      'stansworld_id=abc; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000',
    );
  });

  it('reads the token out of a cookie header', () => {
    expect(readIdentityToken('a=1; stansworld_id=tok; b=2')).toBe('tok');
    expect(readIdentityToken('xstansworld_id=tok')).toBeUndefined();
    expect(readIdentityToken(undefined)).toBeUndefined();
  });
});

describe('isOriginAllowed', () => {
  const allowed = normaliseOrigins(['http://127.0.0.1:5400/', 'http://localhost:5400']);
  it('accepts only listed origins; a missing or null origin is refused', () => {
    expect(isOriginAllowed('http://127.0.0.1:5400', allowed)).toBe(true);
    expect(isOriginAllowed('http://localhost:5400', allowed)).toBe(true);
    for (const bad of [
      undefined,
      'null',
      '',
      'http://evil.example',
      'http://127.0.0.1:5401',
      'https://127.0.0.1:5400',
    ]) {
      expect(isOriginAllowed(bad, allowed)).toBe(false);
    }
  });
});
