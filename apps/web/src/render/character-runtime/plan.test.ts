import { describe, expect, it } from 'vitest';
import { CharacterRuntimeError } from './errors';
import { BANDS, planPack } from './plan';
import { syntheticPack } from './syntheticPack';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CharacterRuntimeError) return error.code;
    throw error;
  }
  return undefined;
};

describe('planPack', () => {
  it('reads parts, bands, joints per band, clips and classes from the glTF JSON', () => {
    const plan = planPack(
      syntheticPack({
        alphaModes: { mat_a: 'OPAQUE', mat_b: 'BLEND' },
        clips: [
          { name: 'idle', channels: 1 },
          { name: 'wave', channels: 3 },
        ],
      }),
    );
    expect(BANDS).toEqual(['lodH', 'lod0', 'lod1', 'lod2']);
    expect(plan.parts).toEqual(['body', 'cap']);
    expect(plan.bands.lod0.joints).toEqual(['root', 'spine', 'head', 'hand']);
    expect(plan.bands.lod1.joints).toEqual(['root', 'spine', 'head']);
    expect(plan.bands.lod2.joints).toEqual(['root', 'spine']);
    expect(plan.bands.lod2.meshes.map((m) => [m.part, m.node, m.class])).toEqual([
      ['body', 'body_lod2', 'opaque'],
      ['cap', 'cap_lod2', 'glass'],
    ]);
    expect(plan.bands.lod0.classes).toEqual(['opaque', 'glass']);
    expect(plan.clips).toEqual([
      { name: 'idle', tracks: 1 },
      { name: 'wave', tracks: 3 },
    ]);
    expect(plan.tinted).toEqual(['mat_a']);
  });

  it('orders the classes opaque, cutout, glass and maps MASK to cutout', () => {
    const plan = planPack(syntheticPack({ alphaModes: { mat_a: 'BLEND', mat_b: 'MASK' } }));
    expect(plan.bands.lodH.classes).toEqual(['cutout', 'glass']);
  });

  it('refuses a band that lacks a part', () => {
    expect(codeOf(() => planPack(syntheticPack({ dropNode: 'cap_lod1' })))).toBe('missing-band');
  });

  it('refuses a part that wears another skin than the rest of its band', () => {
    expect(codeOf(() => planPack(syntheticPack({ skinOf: { cap_lod0: 0 } })))).toBe(
      'skin-mismatch',
    );
  });

  it('refuses a clip with no tracks', () => {
    expect(
      codeOf(() =>
        planPack(
          syntheticPack({
            clips: [
              { name: 'idle', channels: 1 },
              { name: 'dead', channels: 0 },
            ],
          }),
        ),
      ),
    ).toBe('empty-clip');
  });

  it('refuses an alpha mode it does not know', () => {
    expect(codeOf(() => planPack(syntheticPack({ alphaModes: { mat_a: 'ADD' } })))).toBe(
      'unknown-alpha',
    );
  });

  it('refuses a tinted material without the tint-mask extension, but not glass', () => {
    expect(codeOf(() => planPack(syntheticPack({ tinted: { mat_a: false } })))).toBe(
      'missing-tint-mask',
    );
    expect(
      codeOf(() =>
        planPack(syntheticPack({ alphaModes: { mat_b: 'BLEND' }, tinted: { mat_b: false } })),
      ),
    ).toBeUndefined();
  });

  it('refuses a pack with no Parts node, a mesh node with no skin and a mesh with no material', () => {
    const noParts = syntheticPack();
    noParts.nodes = (noParts.nodes ?? []).filter((n) => n.name !== 'Parts');
    expect(codeOf(() => planPack(noParts))).toBe('bad-pack');
    const noSkin = syntheticPack();
    delete noSkin.nodes?.find((n) => n.name === 'body_lod0')?.skin;
    expect(codeOf(() => planPack(noSkin))).toBe('bad-pack');
    const noMaterial = syntheticPack();
    noMaterial.meshes = (noMaterial.meshes ?? []).map((m, i) =>
      i === 0 ? { primitives: [{}] } : m,
    );
    expect(codeOf(() => planPack(noMaterial))).toBe('bad-pack');
  });

  it('carries the error code and a readable message', () => {
    try {
      planPack(syntheticPack({ dropNode: 'body_lodH' }));
      expect.unreachable('the plan must fail');
    } catch (error) {
      expect(error).toBeInstanceOf(CharacterRuntimeError);
      expect((error as Error).message).toContain('body_lodH');
    }
  });
});

// A tint-mask reference must name a texture of the document: an integer from 0 to the number of
// textures less one. Anything else is the typed error, never a pack that loads without its mask.
describe('planPack: the tint-mask reference', () => {
  const TEXTURES = 2;
  const withExtension = (extension: unknown, material = 0, alpha?: string) => {
    const pack = syntheticPack(alpha ? { alphaModes: { mat_b: alpha } } : {});
    pack.textures = Array.from({ length: TEXTURES }, () => ({}));
    (pack.materials ?? [])[material].extensions =
      extension === 'foreign'
        ? { KHR_materials_unlit: {} }
        : { STANSWORLD_tint_mask: extension as object };
    return pack;
  };

  it('refuses a reference in a document with no textures array', () => {
    const pack = withExtension({ tintMaskTexture: { index: 0 } });
    delete pack.textures;
    expect(codeOf(() => planPack(pack))).toBe('missing-tint-mask');
  });

  it('accepts a valid reference at either end of the texture list', () => {
    expect(
      codeOf(() => planPack(withExtension({ tintMaskTexture: { index: 0 } }))),
    ).toBeUndefined();
    expect(
      codeOf(() => planPack(withExtension({ tintMaskTexture: { index: TEXTURES - 1 } }))),
    ).toBeUndefined();
  });

  it.each([
    ['an extension with no texture', {}],
    ['a tintMaskTexture with no index', { tintMaskTexture: {} }],
    ['a negative index', { tintMaskTexture: { index: -1 } }],
    ['a fractional index', { tintMaskTexture: { index: 1.5 } }],
    ['a string index', { tintMaskTexture: { index: '0' } }],
    ['an index equal to the texture count', { tintMaskTexture: { index: TEXTURES } }],
    ['an index far out of range', { tintMaskTexture: { index: 99 } }],
  ])('refuses %s, naming the material', (_label, extension) => {
    for (const [material, alpha] of [
      [0, undefined],
      [1, 'BLEND'],
    ] as const) {
      let caught: unknown;
      try {
        planPack(withExtension(extension, material, alpha));
      } catch (error) {
        caught = error;
      }
      expect(caught, `material ${material} ${alpha ?? ''}`).toBeInstanceOf(CharacterRuntimeError);
      expect((caught as CharacterRuntimeError).code).toBe('missing-tint-mask');
      expect((caught as Error).message).toContain(material === 0 ? 'mat_a' : 'mat_b');
    }
  });

  it('refuses a material that is not glass and carries only another extension', () => {
    expect(codeOf(() => planPack(withExtension('foreign')))).toBe('missing-tint-mask');
  });

  it('says why: no texture, or the index and the texture count', () => {
    expect(() => planPack(withExtension({}))).toThrow(/names no texture/);
    expect(() => planPack(withExtension({ tintMaskTexture: { index: 99 } }))).toThrow(
      /index 99 is out of range \(2 textures\)/,
    );
  });
});
