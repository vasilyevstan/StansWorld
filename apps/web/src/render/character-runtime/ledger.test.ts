import { describe, expect, it } from 'vitest';
import { CharacterRuntimeError } from './errors';
import { TextureLedger, textureBytes } from './ledger';
import { TIER_CAP_BYTES, tierVerdict } from './tier';

const MIB = 1024 * 1024;

describe('textureBytes', () => {
  it('counts a level that has shrunk past one texel as one texel', () => {
    // 4x4, 2x2, 1x1 and a fourth level that is still 1x1
    expect(textureBytes('RGBA8', 4, 4, 4)).toBe((16 + 4 + 1 + 1) * 4);
  });

  it('counts 4 bytes a texel over the whole mip chain for RGBA8', () => {
    expect(textureBytes('RGBA8', 4, 4, 1)).toBe(64);
    // 256*256 + 128*128 + ... + 1 texels
    let texels = 0;
    for (let s = 256; s >= 1; s >>= 1) texels += s * s;
    expect(textureBytes('RGBA8', 256, 256, 9)).toBe(texels * 4);
  });

  it('counts whole blocks for a compressed format, at least one block a level', () => {
    expect(textureBytes('BC7', 4096, 2048, 1)).toBe(8 * MIB);
    expect(textureBytes('BC1', 8, 8, 1)).toBe(4 * 8);
    // 4x4 then 2x2 then 1x1 are each one block
    expect(textureBytes('ASTC_4x4', 4, 4, 3)).toBe(3 * 16);
    expect(textureBytes('ETC2_RGB', 10, 6, 1)).toBe(3 * 2 * 8);
  });

  it('refuses a format it has no block size for', () => {
    expect(() => textureBytes('PVRTC_4', 4, 4, 1)).toThrow(CharacterRuntimeError);
    expect(() => textureBytes('BC7', 0, 4, 1)).toThrow(CharacterRuntimeError);
    expect(() => textureBytes('BC7', 4, 0, 1)).toThrow(CharacterRuntimeError);
  });

  it('refuses a texture with no mip levels instead of counting it as zero bytes', () => {
    const ledger = new TextureLedger();
    let caught: unknown;
    try {
      ledger.acquire('z', { format: 'BC7', width: 16, height: 16, levels: 0 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CharacterRuntimeError);
    expect((caught as CharacterRuntimeError).code).toBe('unknown-format');
  });

  it('uses the published block sizes for one 4x4 block', () => {
    const block = (format: string) => textureBytes(format, 4, 4, 1);
    expect([block('BC3'), block('ETC2_RGBA'), block('ETC1')]).toEqual([16, 16, 8]);
    expect([block('BC7'), block('ASTC_4x4'), block('BC1'), block('ETC2_RGB')]).toEqual([
      16, 16, 8, 8,
    ]);
  });
});

// The plan's own vector: the same eleven 4096 x 2048 textures.
describe('the texture budget vector', () => {
  const sized = (format: string) => {
    const ledger = new TextureLedger();
    for (let i = 0; i < 11; i++)
      ledger.acquire(`tex${i}`, { format, width: 4096, height: 2048, levels: 1 });
    return ledger.totalBytes;
  };

  it('is 88 MiB compressed and 352 MiB as RGBA8', () => {
    expect(sized('BC7')).toBe(88 * MIB);
    expect(sized('RGBA8')).toBe(352 * MIB);
  });

  it('passes both tiers compressed and fails both as RGBA8', () => {
    expect(tierVerdict(sized('BC7'), 'high').ok).toBe(true);
    expect(tierVerdict(sized('RGBA8'), 'high').ok).toBe(false);
    expect(tierVerdict(sized('BC7'), 'medium').ok).toBe(true);
    expect(tierVerdict(sized('RGBA8'), 'medium').ok).toBe(false);
  });
});

describe('tierVerdict', () => {
  it('accepts the cap itself and refuses one byte more, on both tiers', () => {
    expect(TIER_CAP_BYTES).toEqual({ high: 300 * MIB, medium: 160 * MIB });
    for (const tier of ['high', 'medium'] as const) {
      const cap = TIER_CAP_BYTES[tier];
      expect(tierVerdict(cap, tier)).toMatchObject({ ok: true, bytes: cap, capBytes: cap });
      expect(tierVerdict(cap + 1, tier).ok).toBe(false);
      expect(tierVerdict(0, tier).ok).toBe(true);
    }
  });

  it('says what was refused', () => {
    const verdict = tierVerdict(161 * MIB, 'medium');
    expect(verdict.message).toContain('unsupported texture tier');
    expect(verdict.message).toContain('161');
    expect(verdict.message).toContain('160');
  });
});

describe('TextureLedger', () => {
  const info = { format: 'BC7', width: 16, height: 16, levels: 1 };

  it('sums the bytes of distinct textures and counts one texture asked for twice once', () => {
    const ledger = new TextureLedger();
    expect(ledger.acquire('a', info)).toBe(true);
    expect(ledger.acquire('a', info)).toBe(false);
    ledger.acquire('b', { format: 'RGBA8', width: 4, height: 4, levels: 1 });
    expect(ledger.count).toBe(2);
    expect(ledger.totalBytes).toBe(16 * 16 + 64);
    expect(ledger.format).toBe('BC7+RGBA8');
  });

  it('keeps a texture until every holder has released it, then frees it', () => {
    const ledger = new TextureLedger();
    ledger.acquire('a', info);
    ledger.acquire('a', info);
    expect(ledger.release('a')).toBe(false);
    expect(ledger.count).toBe(1);
    expect(ledger.release('a')).toBe(true);
    expect(ledger.count).toBe(0);
    expect(ledger.totalBytes).toBe(0);
    expect(ledger.format).toBe('');
    expect(() => ledger.release('a')).toThrow(CharacterRuntimeError);
  });

  it('reports each held texture with its key, format and bytes, and the formats sorted and distinct', () => {
    const ledger = new TextureLedger();
    ledger.acquire('x', { format: 'RGBA8', width: 4, height: 4, levels: 1 });
    ledger.acquire('y', info);
    ledger.acquire('z', { format: 'RGBA8', width: 2, height: 2, levels: 1 });
    expect(ledger.entries()).toEqual([
      { key: 'x', format: 'RGBA8', bytes: 64 },
      { key: 'y', format: 'BC7', bytes: 256 },
      { key: 'z', format: 'RGBA8', bytes: 16 },
    ]);
    expect(ledger.format).toBe('BC7+RGBA8');
  });

  it('adds test bytes to the total and not to the texture count', () => {
    const ledger = new TextureLedger();
    ledger.acquire('a', info);
    ledger.addExtra(1000);
    expect(ledger.totalBytes).toBe(256 + 1000);
    expect(ledger.count).toBe(1);
  });
});
