import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Scratch databases live under the git-ignored data/ directory of the repository, not the system temp dir.
const scratchRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../data');

export interface TempDir {
  dir: string;
  file(name: string): string;
  remove(): void;
}

export function makeTempDir(prefix = 'test-'): TempDir {
  mkdirSync(scratchRoot, { recursive: true });
  const dir = mkdtempSync(join(scratchRoot, prefix));
  return {
    dir,
    file: (name) => join(dir, name),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// A minimal but complete WebP container of `total` bytes (the magic bytes and sizes are real).
export function fakeWebp(total = 64, chunk = 'VP8 '): Uint8Array {
  const out = new Uint8Array(total);
  out.set(Buffer.from('RIFF'), 0);
  new DataView(out.buffer).setUint32(4, total - 8, true);
  out.set(Buffer.from('WEBP'), 8);
  out.set(Buffer.from(chunk), 12);
  return out;
}
