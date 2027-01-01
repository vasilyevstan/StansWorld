import { describe, expect, it } from 'vitest';
import {
  MaterialsError,
  type MaterialsFile,
  checkMaterialSlots,
  parseMaterials,
  resolveInside,
  specOf,
} from './materials';

const valid = {
  version: 1,
  materials: {
    mat_body: {
      baseColor: 'maps/atlas_baseColor.png',
      normal: 'maps/atlas_normal.png',
      orm: 'maps/atlas_orm.png',
      tintMask: 'maps/atlas_tintMask.png',
      tinted: true,
    },
    mat_glass: {
      baseColor: 'maps/glass_baseColor.png',
      normal: 'maps/glass_normal.png',
      orm: 'maps/glass_orm.png',
      tinted: false,
    },
  },
};

describe('parseMaterials', () => {
  it('reads a well-formed file', () => {
    expect(parseMaterials(valid)).toEqual(valid);
  });

  it('copies only the known keys, so later mutation of the input cannot leak in', () => {
    const parsed = parseMaterials(valid);
    expect(parsed).not.toBe(valid);
    expect(parsed.materials.mat_body).not.toBe(valid.materials.mat_body);
  });

  it('keeps a material named __proto__ as an entry of its own, not as the table’s prototype', () => {
    const parsed = parseMaterials(
      JSON.parse('{"version":1,"materials":{"__proto__":{"baseColor":"maps/a.png"}}}'),
    );
    expect(Object.keys(parsed.materials)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(parsed.materials)).toBe(Object.prototype);
    expect(Object.hasOwn(parsed.materials, 'baseColor')).toBe(false);
    expect(checkMaterialSlots(parsed)).toEqual([
      'material "__proto__" declares no normal map',
      'material "__proto__" declares no orm map',
    ]);
  });
});

describe('specOf', () => {
  const file = parseMaterials(valid);

  it('finds a material by its own name', () => {
    expect(specOf(file, 'mat_glass')).toEqual(valid.materials.mat_glass);
  });

  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__', 'mat_missing'])(
    'finds nothing for %s, which is not a material of the file',
    (name) => {
      expect(specOf(file, name)).toBeUndefined();
    },
  );
});

describe('parseMaterials refusals', () => {
  it.each([
    ['not an object', 'text'],
    ['an array', []],
    ['another version', { version: 2, materials: {} }],
    ['no materials table', { version: 1 }],
    ['a materials array', { version: 1, materials: [] }],
    ['a material that is not an object', { version: 1, materials: { a: 'maps/a.png' } }],
    ['an unknown key', { version: 1, materials: { a: { baseColour: 'a.png' } } }],
    ['a non-string path', { version: 1, materials: { a: { baseColor: 7 } } }],
    ['an empty path', { version: 1, materials: { a: { baseColor: '' } } }],
    ['a non-boolean tinted flag', { version: 1, materials: { a: { tinted: 'yes' } } }],
  ])('refuses %s', (_name, value) => {
    expect(() => parseMaterials(value)).toThrow(MaterialsError);
  });
});

describe('resolveInside', () => {
  it('resolves a path below the stage folder', () => {
    expect(resolveInside('/scratch/stage', 'maps/a.png')).toBe('/scratch/stage/maps/a.png');
  });

  it.each(['../a.png', '/etc/passwd', 'maps/../../a.png', '../stage2/a.png', '..'])(
    'refuses "%s"',
    (relative) => {
      expect(() => resolveInside('/scratch/stage', relative)).toThrow(MaterialsError);
    },
  );
});

describe('G8 material slots', () => {
  it('passes a material with every slot, and an untinted one without a tint mask', () => {
    expect(checkMaterialSlots(parseMaterials(valid))).toEqual([]);
  });

  it('fails a material that lacks a required map', () => {
    const file: MaterialsFile = {
      version: 1,
      materials: { mat_a: { baseColor: 'a.png', tinted: false }, mat_b: { orm: 'b.png' } },
    };
    expect(checkMaterialSlots(file)).toEqual([
      'material "mat_a" declares no normal map',
      'material "mat_a" declares no orm map',
      'material "mat_b" declares no baseColor map',
      'material "mat_b" declares no normal map',
    ]);
  });

  it('fails a tinted material without a tint mask', () => {
    const file: MaterialsFile = {
      version: 1,
      materials: { mat_a: { baseColor: 'a.png', normal: 'n.png', orm: 'o.png', tinted: true } },
    };
    expect(checkMaterialSlots(file)).toEqual([
      'material "mat_a" is tinted but declares no tintMask map',
    ]);
  });
});
