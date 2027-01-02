import { CompressedTexture, RGBA_ETC2_EAC_Format, RGBA_S3TC_DXT5_Format } from 'three';
import { describe, expect, it } from 'vitest';
import { TextureLedger } from './ledger';
import { TexturePool, textureInfo, textureKey } from './textures';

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

// The real pool, lease and ledger; a texture's dispose listener is user code that can throw.
describe('texture teardown with a dispose listener that throws (E10)', () => {
  const setup = async (count: number) => {
    const ledger = new TextureLedger();
    const made: CompressedTexture[] = [];
    const loader = {
      load: (_url: string, onLoad: (t: CompressedTexture) => void) => {
        const texture = compressed(RGBA_ETC2_EAC_Format, 1);
        made.push(texture);
        onLoad(texture);
      },
    };
    const pool = new TexturePool(loader as never, ledger);
    const lease = pool.lease();
    const urls = Array.from({ length: count }, (_, i) => `/t${i}.ktx2`);
    for (const url of urls) lease.loader.load(url, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const disposed: number[] = [];
    const errors: Error[] = [];
    const failing = new Set<number>();
    made.forEach((texture, i) =>
      texture.addEventListener('dispose', () => {
        disposed.push(i);
        if (failing.has(i)) {
          const error = new Error(`texture ${i}`);
          errors.push(error);
          throw error;
        }
      }),
    );
    return { ledger, made, pool, lease, urls, disposed, errors, failing };
  };

  const thrownBy = (work: () => void): unknown => {
    try {
      work();
    } catch (error) {
      return error;
    }
    return 'nothing thrown';
  };

  it('R6a: lease.release() disposes every texture and drops every hold when the first one throws', async () => {
    const t = await setup(3);
    t.lease.commit({ initTexture: () => undefined } as never);
    expect(t.ledger.count).toBe(3);
    t.failing.add(0);
    expect(thrownBy(() => t.lease.release())).toBe(t.errors[0]);
    expect(t.disposed.sort()).toEqual([0, 1, 2]);
    expect(t.ledger.count).toBe(0);
    expect(t.urls.map((url) => t.pool.textureOf(textureKey(url)))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(
      thrownBy(() => t.lease.release()),
      'a second release has nothing left',
    ).toBe('nothing thrown');
  });

  it('R6a with the throwing texture in the middle: the rest still go and the first error is the one kept', async () => {
    const t = await setup(3);
    t.lease.commit({ initTexture: () => undefined } as never);
    t.failing.add(1);
    t.failing.add(2);
    expect(thrownBy(() => t.lease.release())).toBe(t.errors[0]);
    expect(t.errors).toHaveLength(2);
    expect(t.disposed.sort()).toEqual([0, 1, 2]);
    expect(t.ledger.count).toBe(0);
  });

  it('R6b: pool.dispose() disposes every decoded texture when the first one throws', async () => {
    const t = await setup(3);
    t.failing.add(0);
    expect(thrownBy(() => t.pool.dispose())).toBe(t.errors[0]);
    expect(t.disposed.sort()).toEqual([0, 1, 2]);
    expect(t.urls.map((url) => t.pool.textureOf(textureKey(url)))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});
