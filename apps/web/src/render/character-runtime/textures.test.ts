import { CompressedTexture, RGBA_ETC2_EAC_Format, RGBA_S3TC_DXT5_Format } from 'three';
import { describe, expect, it } from 'vitest';
import { textureInfo, textureKey } from './textures';

function compressed(format: number, levels: number): CompressedTexture {
  const mipmaps = Array.from({ length: levels }, (_, i) => ({
    data: new Uint8Array(16),
    width: 16 >> i,
    height: 16 >> i,
  }));
  return new CompressedTexture(mipmaps, 16, 16, format as never);
}

describe('textureInfo', () => {
  it('reads the mip chain, the size of the first level and a label per format', () => {
    expect(textureInfo(compressed(RGBA_ETC2_EAC_Format, 3))).toEqual({
      format: 'ETC2_RGBA',
      width: 16,
      height: 16,
      levels: 3,
    });
    expect(textureInfo(compressed(RGBA_S3TC_DXT5_Format, 1)).format).toBe('BC3');
  });
});

describe('textureKey', () => {
  it('gives one name to every spelling of an address', () => {
    expect(textureKey('/tex/a/../b.ktx2')).toBe(textureKey('/tex/b.ktx2'));
    expect(textureKey('/tex/b.ktx2')).toMatch(/^https?:\/\/.+\/tex\/b\.ktx2$/);
  });
});
