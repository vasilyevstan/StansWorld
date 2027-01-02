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
