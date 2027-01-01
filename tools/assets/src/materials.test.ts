import { describe, expect, it } from 'vitest';
import type { GltfJson } from './gltfJson';
import {
  MaterialsError,
  type MaterialsFile,
  checkMaterialBindings,
  checkMaterialSlots,
  checkMaterialTextures,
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
  const notAFile = 'a materials file must be {"version": 1, "materials": {...}}';
  it.each([
    ['not an object', 'text', notAFile],
    ['an array', [], notAFile],
    ['another version', { version: 2, materials: {} }, notAFile],
    ['no materials table', { version: 1 }, notAFile],
    ['a materials array', { version: 1, materials: [] }, notAFile],
    [
      'a material that is not an object',
      { version: 1, materials: { a: 'maps/a.png' } },
      'material "a" must be an object',
    ],
    [
      'an array as a material',
      { version: 1, materials: { a: [] } },
      'material "a" must be an object',
    ],
    ['a null material', { version: 1, materials: { a: null } }, 'material "a" must be an object'],
    [
      'an unknown key',
      { version: 1, materials: { a: { baseColour: 'a.png' } } },
      'material "a" has an unknown key "baseColour"',
    ],
    [
      'a non-string path',
      { version: 1, materials: { a: { baseColor: 7 } } },
      'material "a": baseColor must be a file path',
    ],
    [
      'an empty path',
      { version: 1, materials: { a: { baseColor: '' } } },
      'material "a": baseColor must be a file path',
    ],
    [
      'a non-boolean tinted flag',
      { version: 1, materials: { a: { tinted: 'yes' } } },
      'material "a": tinted must be true or false',
    ],
  ])('refuses %s', (_name, value, message) => {
    expect(() => parseMaterials(value)).toThrow(new MaterialsError(message));
  });
});

describe('resolveInside', () => {
  it('resolves a path below the stage folder', () => {
    expect(resolveInside('/scratch/stage', 'maps/a.png')).toBe('/scratch/stage/maps/a.png');
  });

  it.each([
    '../a.png',
    '/etc/passwd',
    'maps/../../a.png',
    '../stage2/a.png',
    '..',
    // absolute paths are refused even where they point into the stage folder
    '/scratch/stage/maps/a.png',
  ])('refuses "%s"', (relative) => {
    expect(() => resolveInside('/scratch/stage', relative)).toThrow(
      new MaterialsError(`path "${relative}" leaves the stage folder`),
    );
  });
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

  it('lists the missing tint mask after the missing required maps', () => {
    const file: MaterialsFile = { version: 1, materials: { mat_a: { tinted: true } } };
    expect(checkMaterialSlots(file)).toEqual([
      'material "mat_a" declares no baseColor map',
      'material "mat_a" declares no normal map',
      'material "mat_a" declares no orm map',
      'material "mat_a" is tinted but declares no tintMask map',
    ]);
  });
});

describe('G8 checkMaterialBindings', () => {
  const primitive = (material?: number) => ({
    attributes: { POSITION: 0 },
    ...(material === undefined ? {} : { material }),
  });

  it('passes primitives that all name a material that exists (false-positive control)', () => {
    const json: GltfJson = {
      materials: [{ name: 'a' }, { name: 'b' }],
      meshes: [{ primitives: [primitive(0), primitive(1)] }, { primitives: [primitive(1)] }],
    };
    expect(checkMaterialBindings(json)).toEqual([]);
  });

  it('passes a pack without meshes', () => {
    expect(checkMaterialBindings({})).toEqual([]);
  });

  it('fails every primitive without a material, naming the mesh or its index', () => {
    const json: GltfJson = {
      materials: [{ name: 'a' }],
      meshes: [
        { name: 'body_lod0', primitives: [primitive(0), primitive()] },
        { primitives: [primitive()] },
      ],
    };
    expect(checkMaterialBindings(json)).toEqual([
      'mesh "body_lod0" primitive 1 has no material',
      'mesh "1" primitive 0 has no material',
    ]);
  });

  it('fails a material that does not exist, and accepts material 0 (zero is a valid index)', () => {
    const json: GltfJson = {
      materials: [{ name: 'a' }],
      meshes: [{ name: 'm', primitives: [primitive(0), primitive(1)] }],
    };
    expect(checkMaterialBindings(json)).toEqual([
      'mesh "m" primitive 1 uses material 1, which does not exist',
    ]);
  });
});

describe('G8 checkMaterialTextures', () => {
  const primitive = (material?: number) => ({
    attributes: { POSITION: 0 },
    ...(material === undefined ? {} : { material }),
  });
  const bound = {
    pbrMetallicRoughness: {
      baseColorTexture: { index: 0 },
      metallicRoughnessTexture: { index: 2 },
    },
    normalTexture: { index: 1 },
    occlusionTexture: { index: 2 },
  };
  const without = (...slots: ('baseColor' | 'metallicRoughness' | 'normal' | 'occlusion')[]) => {
    const material = structuredClone(bound) as NonNullable<GltfJson['materials']>[number];
    if (slots.includes('baseColor')) delete material.pbrMetallicRoughness!.baseColorTexture;
    if (slots.includes('metallicRoughness')) {
      delete material.pbrMetallicRoughness!.metallicRoughnessTexture;
    }
    if (slots.includes('normal')) delete material.normalTexture;
    if (slots.includes('occlusion')) delete material.occlusionTexture;
    return material;
  };
  const pack = (...materials: NonNullable<GltfJson['materials']>): GltfJson => ({
    materials,
    meshes: [{ primitives: materials.map((_, index) => primitive(index)) }],
  });

  it('passes materials that bind all four textures (false-positive control)', () => {
    expect(checkMaterialTextures(pack({ name: 'a', ...bound }, { name: 'b', ...bound }))).toEqual(
      [],
    );
  });

  it.each(['baseColor', 'metallicRoughness', 'normal', 'occlusion'] as const)(
    'fails a material without its %s texture',
    (slot) => {
      expect(checkMaterialTextures(pack({ name: 'mat_body', ...without(slot) }))).toEqual([
        `material "mat_body" has no ${slot} texture`,
      ]);
    },
  );

  it('lists every missing texture of one material in slot order, in one finding', () => {
    expect(
      checkMaterialTextures(pack({ name: 'mat_body', ...without('normal', 'baseColor') })),
    ).toEqual(['material "mat_body" has no baseColor, normal textures']);
    expect(checkMaterialTextures(pack({ name: 'mat_flat' }))).toEqual([
      'material "mat_flat" has no baseColor, metallicRoughness, normal, occlusion textures',
    ]);
  });

  it('reports one finding per material, however many primitives use it', () => {
    const json: GltfJson = {
      materials: [{ name: 'mat_body', ...without('normal') }],
      meshes: [{ primitives: [primitive(0), primitive(0)] }, { primitives: [primitive(0)] }],
    };
    expect(checkMaterialTextures(json)).toEqual(['material "mat_body" has no normal texture']);
  });

  it('judges only the materials a primitive uses', () => {
    const json: GltfJson = {
      materials: [{ name: 'mat_used', ...bound }, { name: 'mat_spare' }],
      meshes: [{ primitives: [primitive(0)] }],
    };
    expect(checkMaterialTextures(json)).toEqual([]);
  });

  it('names a material without a name by its index', () => {
    expect(checkMaterialTextures(pack({ ...without('occlusion') }))).toEqual([
      'material "0" has no occlusion texture',
    ]);
  });

  it('leaves a primitive without a material, or with a material that does not exist, to the binding gate', () => {
    const json: GltfJson = {
      materials: [{ name: 'a', ...bound }],
      meshes: [{ primitives: [primitive(), primitive(5), primitive(0)] }],
    };
    expect(checkMaterialTextures(json)).toEqual([]);
  });

  it('passes a pack without meshes or materials', () => {
    expect(checkMaterialTextures({})).toEqual([]);
  });
});
