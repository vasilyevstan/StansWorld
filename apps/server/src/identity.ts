import { createHash, randomBytes } from 'node:crypto';

export const IDENTITY_COOKIE = 'stansworld_id';
export const IDENTITY_MAX_AGE_S = 31_536_000;
const TOKEN_BYTES = 16;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

// A server-issued random 128-bit token, base64url. Only its SHA-256 is ever stored.
export function issueToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

export function hashToken(token: string): Uint8Array | undefined {
  if (!TOKEN_PATTERN.test(token)) return undefined;
  const bytes = Buffer.from(token, 'base64url');
  // 22 characters carry 132 bits: refuse non-canonical spellings of the same 128.
  if (bytes.length !== TOKEN_BYTES || bytes.toString('base64url') !== token) return undefined;
  return Uint8Array.from(createHash('sha256').update(bytes).digest());
}

export function readIdentityToken(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === IDENTITY_COOKIE) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export function identityCookie(token: string): string {
  return `${IDENTITY_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${IDENTITY_MAX_AGE_S}`;
}

export function playerKey(playerId: Uint8Array): string {
  return Buffer.from(playerId).toString('hex');
}

export function normaliseOrigins(origins: readonly string[]): Set<string> {
  return new Set(origins.map((origin) => new URL(origin).origin));
}

// Shared by HTTP writes and the WebSocket upgrade. A missing or "null" Origin is refused: every
// browser sends one on a cross-site or non-GET request, so only non-browser clients lack it.
export function isOriginAllowed(origin: string | undefined, allowed: ReadonlySet<string>): boolean {
  return origin !== undefined && allowed.has(origin);
}
