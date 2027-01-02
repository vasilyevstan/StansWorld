import { CharacterRuntimeError } from './errors';

// Bytes a 4x4 block takes, per compressed format label.
const BLOCK_BYTES: Record<string, number> = {
  ASTC_4x4: 16,
  BC7: 16,
  BC3: 16,
  BC1: 8,
  ETC2_RGBA: 16,
  ETC2_RGB: 8,
  ETC1: 8,
};

// Device memory of one texture with `levels` mip levels: whole blocks for a compressed format
// (at least one a level), 4 bytes a texel for RGBA8.
export function textureBytes(
  format: string,
  width: number,
  height: number,
  levels: number,
): number {
  const block = BLOCK_BYTES[format];
  if (format !== 'RGBA8' && block === undefined)
    throw new CharacterRuntimeError('unknown-format', `no block size for texture format ${format}`);
  if (!(width > 0 && height > 0 && levels > 0))
    throw new CharacterRuntimeError(
      'unknown-format',
      `a ${format} texture of ${width}x${height} with ${levels} levels has no size`,
    );
  let total = 0;
  for (let level = 0; level < levels; level++) {
    const w = Math.max(1, width >> level);
    const h = Math.max(1, height >> level);
    total += format === 'RGBA8' ? w * h * 4 : Math.ceil(w / 4) * Math.ceil(h / 4) * block;
  }
  return total;
}

export interface TextureInfo {
  format: string;
  width: number;
  height: number;
  levels: number;
}

export interface LedgerEntry {
  key: string;
  format: string;
  bytes: number;
}

// The textures the runtime holds, one entry per key however many holders it has. Extra bytes are
// added by tests and count towards the total, not towards the number of textures.
export class TextureLedger {
  private readonly held = new Map<string, { format: string; bytes: number; holders: number }>();
  private extra = 0;

  // True when the key was not held before.
  acquire(key: string, info: TextureInfo): boolean {
    const entry = this.held.get(key);
    if (entry) {
      entry.holders++;
      return false;
    }
    const bytes = textureBytes(info.format, info.width, info.height, info.levels);
    this.held.set(key, { format: info.format, bytes, holders: 1 });
    return true;
  }

  // True when this was the last holder and the texture is gone.
  release(key: string): boolean {
    const entry = this.held.get(key);
    if (!entry)
      throw new CharacterRuntimeError(
        'bad-pack',
        `texture ${key} is not held, so it cannot be released`,
      );
    entry.holders--;
    if (entry.holders > 0) return false;
    this.held.delete(key);
    return true;
  }

  holds(key: string): boolean {
    return this.held.has(key);
  }

  addExtra(bytes: number): void {
    this.extra += bytes;
  }

  get extraBytes(): number {
    return this.extra;
  }

  get count(): number {
    return this.held.size;
  }

  get totalBytes(): number {
    let total = this.extra;
    for (const entry of this.held.values()) total += entry.bytes;
    return total;
  }

  // The distinct formats in use, sorted and joined by "+"; empty when nothing is held.
  get format(): string {
    return [...new Set([...this.held.values()].map((e) => e.format))].sort().join('+');
  }

  entries(): LedgerEntry[] {
    return [...this.held.entries()].map(([key, e]) => ({
      key,
      format: e.format,
      bytes: e.bytes,
    }));
  }
}
