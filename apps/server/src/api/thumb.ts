import { createHash } from 'node:crypto';
import { THUMB_MAX_BYTES } from '../store';

export type ThumbProblem = 'too_large' | 'not_webp';

const ascii = (bytes: Uint8Array, at: number, text: string): boolean =>
  [...text].every((ch, i) => bytes[at + i] === ch.charCodeAt(0));

// A complete WebP container: "RIFF", a size that matches the file exactly, "WEBP" and a known
// first chunk. Trailing bytes after the declared size are refused.
export function checkWebp(bytes: Uint8Array): ThumbProblem | undefined {
  if (bytes.length > THUMB_MAX_BYTES) return 'too_large';
  if (bytes.length < 20 || !ascii(bytes, 0, 'RIFF') || !ascii(bytes, 8, 'WEBP')) return 'not_webp';
  const riffSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(4, true);
  if (riffSize !== bytes.length - 8) return 'not_webp';
  if (!(ascii(bytes, 12, 'VP8 ') || ascii(bytes, 12, 'VP8L') || ascii(bytes, 12, 'VP8X'))) {
    return 'not_webp';
  }
  return undefined;
}

// Cached by revision: the tag carries the revision plus a short content hash.
export function thumbEtag(revision: number, webp: Uint8Array): string {
  return `"r${revision}-${createHash('sha256').update(webp).digest('hex').slice(0, 16)}"`;
}

export function matchesEtag(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch
    .split(',')
    .map((tag) => tag.trim().replace(/^W\//, ''))
    .some((tag) => tag === '*' || tag === etag);
}
