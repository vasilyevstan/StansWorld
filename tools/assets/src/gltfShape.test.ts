import { describe, expect, it } from 'vitest';
import { checkGltfShape } from './gltfShape';

/** A document with every kind of reference the checker follows, all of them in range. */
function valid(): Record<string, unknown> {
  return {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      {
        name: 'root',
        children: [1],
        translation: [0, 0, 0],
        rotation: [0, 0, 0, 1],
        scale: [1, 1, 1],
      },
      { name: 'leaf', mesh: 0, skin: 0, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
    ],
    skins: [{ joints: [0], inverseBindMatrices: 1 }],
    meshes: [
      { name: 'mesh', primitives: [{ attributes: { POSITION: 0 }, indices: 2, material: 0 }] },
    ],
    materials: [
      {
        name: 'mat',
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
          metallicRoughnessTexture: { index: 0 },
        },
        normalTexture: { index: 0 },
        occlusionTexture: { index: 0 },
        emissiveTexture: { index: 0 },
        extensions: { STANSWORLD_tint_mask: { tintMaskTexture: { index: 0 } } },
      },
    ],
    textures: [{ source: 0, extensions: { KHR_texture_basisu: { source: 0 } } }],
    images: [{ uri: 'tex/a.ktx2', mimeType: 'image/ktx2' }],
    extensionsUsed: ['EXT_meshopt_compression'],
    extensionsRequired: ['EXT_meshopt_compression'],
    buffers: [{ uri: 'a.bin', byteLength: 200 }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 100 },
      {
        buffer: 0,
        byteOffset: 100,
        byteLength: 100,
        byteStride: 20,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0,
            byteOffset: 0,
            byteLength: 50,
            byteStride: 20,
            count: 5,
            mode: 'ATTRIBUTES',
            filter: 'NONE',
          },
        },
      },
    ],
    accessors: [
      // four strides of 20 bytes and a last element of 12: 92 of the 100 bytes
      { bufferView: 1, componentType: 5126, type: 'VEC3', count: 5 },
      { bufferView: 0, componentType: 5126, type: 'MAT4', count: 1 },
      // 64 + 17 * 2 + 2 = 100 of the 100 bytes: the last element ends exactly at the end
      { bufferView: 0, byteOffset: 64, componentType: 5123, type: 'SCALAR', count: 18 },
    ],
    animations: [
      {
        samplers: [{ input: 2, output: 0 }],
        channels: [{ sampler: 0, target: { node: 1, path: 'translation' } }],
      },
    ],
  };
}

/** Sets or, with `undefined`, removes the value at a dotted path such as `buffers.0.byteLength`. */
function set(json: Record<string, unknown>, dotted: string, value: unknown): void {
  const keys = dotted.split('.');
  const last = keys.pop() as string;
  let target = json;
  for (const key of keys) target = target[key] as Record<string, unknown>;
  if (value === undefined) delete target[last];
  else target[last] = value;
}

type Change = [path: string, value: unknown];

describe('G11 glTF shape', () => {
  it('accepts a document whose references and ranges are all in bounds (the control)', () => {
    expect(checkGltfShape(valid())).toEqual([]);
  });

  it('accepts a document with no tables at all apart from the asset', () => {
    expect(checkGltfShape({ asset: { version: '2.0' } })).toEqual([]);
  });

  it.each([null, [], 5, 'gltf', true])('refuses a root that is not an object: %j', (root) => {
    expect(checkGltfShape(root)).toEqual(['the root must be an object']);
  });

  it.each<[string, Change, string]>([
    ['a missing asset', ['asset', undefined], 'asset.version must be "2.0"'],
    ['another version', ['asset.version', '1.0'], 'asset.version must be "2.0"'],
    ['an asset that is not an object', ['asset', 5], 'asset.version must be "2.0"'],
    [
      'a default scene that does not exist',
      ['scene', 3],
      'the file: default scene 3 does not exist',
    ],
    [
      'extensionsUsed that is not a list',
      ['extensionsUsed', 'EXT'],
      'extensionsUsed must be a list of names',
    ],
    [
      'extensionsRequired with a number',
      ['extensionsRequired', ['a', 5]],
      'extensionsRequired must be a list of names',
    ],
  ])('top level: %s', (_name, [path, value], expected) => {
    const json = valid();
    set(json, path, value);
    expect(checkGltfShape(json)).toEqual([expected]);
  });

  it.each<[string, Change, string]>([
    ['buffers as an object', ['buffers', {}], 'buffers must be a list'],
    ['nodes as a string', ['nodes', 'root'], 'nodes must be a list'],
    ['a node that is a number', ['nodes.1', 5], 'nodes 1 must be an object'],
    ['a buffer that is null', ['buffers.0', null], 'buffers 0 must be an object'],
    ['cameras as an object', ['cameras', {}], 'cameras must be a list'],
    ['samplers as text', ['samplers', 'x'], 'samplers must be a list'],
    ['a sampler that is null', ['samplers', [null]], 'samplers 0 must be an object'],
  ])('tables: %s', (_name, [path, value], expected) => {
    const json = valid();
    set(json, path, value);
    expect(checkGltfShape(json)).toContain(expected);
  });

  it.each([
    'accessors',
    'animations',
    'buffers',
    'bufferViews',
    'cameras',
    'images',
    'materials',
    'meshes',
    'nodes',
    'samplers',
    'scenes',
    'skins',
    'textures',
  ])('every table of the format is a list, or the file is refused: %s', (name) => {
    for (const value of [null, true, 'x', -1, 1.5, {}]) {
      const json = valid();
      set(json, name, value);
      expect(checkGltfShape(json), `${name} = ${JSON.stringify(value)}`).toContain(
        `${name} must be a list`,
      );
    }
  });

  describe('buffers and buffer views', () => {
    it.each<[string, Change, string]>([
      [
        'a buffer without a byteLength',
        ['buffers.0.byteLength', undefined],
        'buffer 0 needs a byteLength above zero',
      ],
      [
        'a buffer of zero bytes',
        ['buffers.0.byteLength', 0],
        'buffer 0 needs a byteLength above zero',
      ],
      [
        'a buffer length with a fraction',
        ['buffers.0.byteLength', 1.5],
        'buffer 0 needs a byteLength above zero',
      ],
      ['a buffer URI that is not text', ['buffers.0.uri', 7], 'buffer 0: uri must be text'],
      [
        'a view over a buffer that does not exist',
        ['bufferViews.0.buffer', 7],
        'buffer view 0: buffer 7 does not exist',
      ],
      [
        'a view without a buffer',
        ['bufferViews.0.buffer', undefined],
        'buffer view 0: buffer is missing',
      ],
      [
        'a view of zero bytes',
        ['bufferViews.0.byteLength', 0],
        'buffer view 0 needs a byteLength above zero',
      ],
      [
        'a view that ends one byte past its buffer',
        ['bufferViews.0.byteLength', 201],
        'buffer view 0 ends at byte 201, beyond the 200 bytes of buffer 0',
      ],
      [
        'a view that starts past its buffer',
        ['bufferViews.0.byteOffset', 200],
        'buffer view 0 ends at byte 300, beyond the 200 bytes of buffer 0',
      ],
      [
        'a view offset with a fraction',
        ['bufferViews.0.byteOffset', 0.5],
        'buffer view 0 has a byteOffset that is not a whole number',
      ],
      [
        'a view offset below zero',
        ['bufferViews.0.byteOffset', -4],
        'buffer view 0 has a byteOffset that is not a whole number',
      ],
      [
        'compressed data from a buffer that does not exist',
        ['bufferViews.1.extensions.EXT_meshopt_compression.buffer', 7],
        'buffer view 1 (compressed data): buffer 7 does not exist',
      ],
      [
        'compressed data of zero bytes',
        ['bufferViews.1.extensions.EXT_meshopt_compression.byteLength', 0],
        'buffer view 1 (compressed data) needs a byteLength above zero',
      ],
      [
        'compressed data that ends past its buffer',
        ['bufferViews.1.extensions.EXT_meshopt_compression.byteLength', 201],
        'buffer view 1 (compressed data) ends at byte 201, beyond the 200 bytes of buffer 0',
      ],
      [
        'compressed data that starts past the end',
        ['bufferViews.1.extensions.EXT_meshopt_compression.byteOffset', 160],
        'buffer view 1 (compressed data) ends at byte 210, beyond the 200 bytes of buffer 0',
      ],
      [
        'a view whose extensions is true',
        ['bufferViews.1.extensions', true],
        'buffer view 1: extensions must be an object',
      ],
      [
        'a view whose extensions is null',
        ['bufferViews.1.extensions', null],
        'buffer view 1: extensions must be an object',
      ],
      [
        'a compressed descriptor that is true, which would skip the decoder',
        ['bufferViews.1.extensions.EXT_meshopt_compression', true],
        'buffer view 1: EXT_meshopt_compression must be an object',
      ],
      [
        'a compressed descriptor that is null',
        ['bufferViews.1.extensions.EXT_meshopt_compression', null],
        'buffer view 1: EXT_meshopt_compression must be an object',
      ],
      [
        'a compressed descriptor that is a list',
        ['bufferViews.1.extensions.EXT_meshopt_compression', []],
        'buffer view 1: EXT_meshopt_compression must be an object',
      ],
      [
        'a compressed descriptor that is text',
        ['bufferViews.1.extensions.EXT_meshopt_compression', 'x'],
        'buffer view 1: EXT_meshopt_compression must be an object',
      ],
      [
        'a compressed descriptor that is a number',
        ['bufferViews.1.extensions.EXT_meshopt_compression', 5],
        'buffer view 1: EXT_meshopt_compression must be an object',
      ],
      [
        'a view stride with a fraction',
        ['bufferViews.0.byteStride', 1.5],
        'buffer view 0 has a byteStride that is not a whole number above zero',
      ],
      [
        'a view stride of zero',
        ['bufferViews.0.byteStride', 0],
        'buffer view 0 has a byteStride that is not a whole number above zero',
      ],
      [
        'a view stride that is text',
        ['bufferViews.0.byteStride', '20'],
        'buffer view 0 has a byteStride that is not a whole number above zero',
      ],
      [
        'a compressed view whose stride is text: one finding, not two',
        ['bufferViews.1.byteStride', '20'],
        'buffer view 1 has a byteStride that is not a whole number above zero',
      ],
    ])('%s', (_name, [path, value], expected) => {
      const json = valid();
      set(json, path, value);
      expect(checkGltfShape(json)).toEqual([expected]);
    });

    it('lets a view end exactly at the end of its buffer (boundary control)', () => {
      const json = valid();
      set(json, 'bufferViews.1.byteLength', 100);
      set(json, 'bufferViews.1.byteOffset', 100);
      expect(checkGltfShape(json)).toEqual([]);
    });
  });

  describe('compressed buffer views (EXT_meshopt_compression)', () => {
    /** A file with one compressed view: `extension` is what the extension carries and `parent` what the view itself carries. */
    function compressedFile(
      extension: Record<string, unknown> = {},
      parent: Record<string, unknown> = {},
    ) {
      return {
        asset: { version: '2.0' },
        buffers: [{ uri: 'a.bin', byteLength: 1000 }],
        bufferViews: [
          {
            buffer: 0,
            byteLength: 64,
            byteStride: 16,
            ...parent,
            extensions: {
              EXT_meshopt_compression: {
                buffer: 0,
                byteLength: 40,
                byteStride: 16,
                count: 4,
                mode: 'ATTRIBUTES',
                ...extension,
              },
            },
          },
        ],
      };
    }
    const place = 'buffer view 0 (compressed data)';

    it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
      ['attributes', {}, {}],
      ['attributes with the filter spelled out', { filter: 'NONE' }, {}],
      [
        'a quaternion track',
        { filter: 'QUATERNION', byteStride: 8 },
        { byteStride: 8, byteLength: 32 },
      ],
      [
        'normals, 4 bytes each',
        { filter: 'OCTAHEDRAL', byteStride: 4 },
        { byteStride: 4, byteLength: 16 },
      ],
      [
        'normals, 8 bytes each',
        { filter: 'OCTAHEDRAL', byteStride: 8 },
        { byteStride: 8, byteLength: 32 },
      ],
      [
        'exponent-coded floats',
        { filter: 'EXPONENTIAL', byteStride: 12 },
        { byteStride: 12, byteLength: 48 },
      ],
      [
        'triangles with 16-bit indices and no stride on the view',
        { mode: 'TRIANGLES', byteStride: 2, count: 6 },
        { byteStride: undefined, byteLength: 12 },
      ],
      [
        'an index sequence with 32-bit indices',
        { mode: 'INDICES', byteStride: 4, count: 5 },
        { byteStride: undefined, byteLength: 20 },
      ],
    ])('accepts %s (the controls for the rules below)', (_name, extension, parent) => {
      expect(checkGltfShape(compressedFile(extension, parent))).toEqual([]);
    });

    it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
      ['no count', { count: undefined }, {}, `${place} needs a count above zero`],
      ['a count of zero', { count: 0 }, {}, `${place} needs a count above zero`],
      ['a count with a fraction', { count: 2.5 }, {}, `${place} needs a count above zero`],
      ['no byteStride', { byteStride: undefined }, {}, `${place} needs a byteStride above zero`],
      ['a byteStride of zero', { byteStride: 0 }, {}, `${place} needs a byteStride above zero`],
      [
        'no mode',
        { mode: undefined },
        {},
        `${place} needs a mode of ATTRIBUTES, TRIANGLES or INDICES`,
      ],
      [
        'an unknown mode',
        { mode: 'QUADS' },
        {},
        `${place} needs a mode of ATTRIBUTES, TRIANGLES or INDICES`,
      ],
      [
        'an unknown filter',
        { filter: 'BLUR' },
        {},
        `${place} has a filter that is not NONE, OCTAHEDRAL, QUATERNION or EXPONENTIAL`,
      ],
      [
        'a filter that is a number',
        { filter: 0 },
        {},
        `${place} has a filter that is not NONE, OCTAHEDRAL, QUATERNION or EXPONENTIAL`,
      ],
      [
        'a view stride that differs from the one of its compressed data',
        {},
        { byteStride: 12 },
        'buffer view 0: byteStride 12 differs from the 16 of its compressed data',
      ],
      [
        'a view length that is not count times stride',
        {},
        { byteLength: 60 },
        'buffer view 0: byteLength 60 must be count 4 times byteStride 16 (64 bytes)',
      ],
      [
        'attributes with a stride that is not a multiple of 4',
        { byteStride: 18 },
        { byteStride: 18, byteLength: 72 },
        `${place}: byteStride 18 must be a multiple of 4 and at most 256 for ATTRIBUTES`,
      ],
      [
        'attributes with a stride above 256',
        { byteStride: 260, count: 1 },
        { byteStride: 260, byteLength: 260 },
        `${place}: byteStride 260 must be a multiple of 4 and at most 256 for ATTRIBUTES`,
      ],
      [
        'triangles with a count that is not a multiple of 3',
        { mode: 'TRIANGLES', byteStride: 2, count: 4 },
        { byteStride: undefined, byteLength: 8 },
        `${place}: count 4 must be a multiple of 3 for TRIANGLES`,
      ],
      [
        'triangles with a stride that is not an index size',
        { mode: 'TRIANGLES', byteStride: 3, count: 6 },
        { byteStride: undefined, byteLength: 18 },
        `${place}: byteStride 3 must be 2 or 4 for TRIANGLES`,
      ],
      [
        'indices with a stride that is not an index size',
        { mode: 'INDICES', byteStride: 8, count: 3 },
        { byteStride: undefined, byteLength: 24 },
        `${place}: byteStride 8 must be 2 or 4 for INDICES`,
      ],
      [
        'a filter on triangles',
        { mode: 'TRIANGLES', byteStride: 2, count: 3, filter: 'OCTAHEDRAL' },
        { byteStride: undefined, byteLength: 6 },
        `${place}: filter OCTAHEDRAL only applies to ATTRIBUTES`,
      ],
      [
        'the normal filter on elements that are not 4 or 8 bytes',
        { filter: 'OCTAHEDRAL', byteStride: 12 },
        { byteStride: 12, byteLength: 48 },
        `${place}: byteStride 12 must be 4 or 8 for the OCTAHEDRAL filter`,
      ],
      [
        'the quaternion filter on elements that are not 8 bytes',
        { filter: 'QUATERNION', byteStride: 16 },
        {},
        `${place}: byteStride 16 must be 8 for the QUATERNION filter`,
      ],
      [
        'the quaternion filter on elements of 4 bytes',
        { filter: 'QUATERNION', byteStride: 4 },
        { byteStride: 4, byteLength: 16 },
        `${place}: byteStride 4 must be 8 for the QUATERNION filter`,
      ],
    ])('fails %s', (_name, extension, parent, expected) => {
      expect(checkGltfShape(compressedFile(extension, parent))).toEqual([expected]);
    });
  });

  describe('accessors', () => {
    it.each<[string, Change, string]>([
      ['a count of zero', ['accessors.0.count', 0], 'accessor 0 needs a count above zero'],
      ['no count', ['accessors.0.count', undefined], 'accessor 0 needs a count above zero'],
      [
        'no component type',
        ['accessors.0.componentType', undefined],
        'accessor 0 needs a valid componentType',
      ],
      [
        'the component type of a signed int',
        ['accessors.0.componentType', 5124],
        'accessor 0 needs a valid componentType',
      ],
      ['an unknown type', ['accessors.0.type', 'VEC5'], 'accessor 0 needs a valid type'],
      [
        'a view that does not exist',
        ['accessors.0.bufferView', 9],
        'accessor 0: buffer view 9 does not exist',
      ],
      [
        'one element more than the view holds',
        ['accessors.2.count', 19],
        'accessor 2 needs 102 bytes of buffer view 0, which has 100',
      ],
      [
        'an offset that pushes the last element out',
        ['accessors.2.byteOffset', 66],
        'accessor 2 needs 102 bytes of buffer view 0, which has 100',
      ],
      [
        'one byte less than the last element of an accessor needs',
        ['bufferViews.0.byteLength', 99],
        'accessor 2 needs 100 bytes of buffer view 0, which has 99',
      ],
      [
        'one stride more than a strided view holds',
        ['accessors.0.count', 6],
        'accessor 0 needs 112 bytes of buffer view 1, which has 100',
      ],
      [
        'an offset with a fraction',
        ['accessors.2.byteOffset', 0.5],
        'accessor 2 has a byteOffset that is not a whole number',
      ],
      [
        'an offset below zero',
        ['accessors.2.byteOffset', -4],
        'accessor 2 has a byteOffset that is not a whole number',
      ],
      [
        'an offset that is text',
        ['accessors.2.byteOffset', '64'],
        'accessor 2 has a byteOffset that is not a whole number',
      ],
      [
        'sparse storage, whose own views nothing here would check',
        ['accessors.0.sparse', { count: 1, indices: { bufferView: 9 }, values: { bufferView: 9 } }],
        'accessor 0 uses sparse storage, which this pipeline does not support',
      ],
      [
        'normalized as text (a loader that tests for truth would normalise it)',
        ['accessors.0.normalized', 'true'],
        'accessor 0: normalized must be true or false',
      ],
      [
        'normalized as a number',
        ['accessors.0.normalized', 1],
        'accessor 0: normalized must be true or false',
      ],
      [
        'normalized as null',
        ['accessors.0.normalized', null],
        'accessor 0: normalized must be true or false',
      ],
    ])('%s', (_name, [path, value], expected) => {
      const json = valid();
      set(json, path, value);
      expect(checkGltfShape(json)).toEqual([expected]);
    });

    it.each([true, false])('accepts normalized: %j (control)', (value) => {
      const json = valid();
      set(json, 'accessors.0.normalized', value);
      expect(checkGltfShape(json)).toEqual([]);
    });

    it('does not ask an accessor without a view for bytes (it reads as zeros)', () => {
      const json = valid();
      set(json, 'accessors.2.bufferView', undefined);
      expect(checkGltfShape(json)).toEqual([]);
    });
  });

  describe('meshes and primitives', () => {
    it.each<[string, Change, string]>([
      [
        'a mesh without primitives',
        ['meshes.0.primitives', []],
        'mesh 0 needs at least one primitive',
      ],
      ['a mesh name that is not text', ['meshes.0.name', 3], 'mesh 0: name must be text'],
      [
        'a primitive that is not an object',
        ['meshes.0.primitives.0', 5],
        'mesh 0 primitive 0 must be an object',
      ],
      [
        'a primitive without attributes',
        ['meshes.0.primitives.0.attributes', undefined],
        'mesh 0 primitive 0 has no attributes',
      ],
      [
        'an attribute over an accessor that does not exist',
        ['meshes.0.primitives.0.attributes.POSITION', 9],
        'mesh 0 primitive 0: POSITION accessor 9 does not exist',
      ],
      [
        'indices over an accessor that does not exist',
        ['meshes.0.primitives.0.indices', 9],
        'mesh 0 primitive 0: index accessor 9 does not exist',
      ],
      [
        'a material that does not exist',
        ['meshes.0.primitives.0.material', 9],
        'mesh 0 primitive 0: material 9 does not exist',
      ],
      [
        'a negative accessor',
        ['meshes.0.primitives.0.attributes.POSITION', -1],
        'mesh 0 primitive 0: POSITION accessor -1 does not exist',
      ],
      [
        'morph targets that are not a list',
        ['meshes.0.primitives.0.targets', {}],
        'mesh 0 primitive 0: targets must be a list',
      ],
      [
        'a morph target that is not an object',
        ['meshes.0.primitives.0.targets', [3]],
        'mesh 0 primitive 0 target 0 must be an object',
      ],
      [
        'a morph target over an accessor that does not exist',
        ['meshes.0.primitives.0.targets', [{ POSITION: 9 }]],
        'mesh 0 primitive 0 target 0: POSITION accessor 9 does not exist',
      ],
    ])('%s', (_name, [path, value], expected) => {
      const json = valid();
      set(json, path, value);
      expect(checkGltfShape(json)).toEqual([expected]);
    });

    it('accepts morph targets whose accessors exist (control)', () => {
      const json = valid();
      set(json, 'meshes.0.primitives.0.targets', [{ POSITION: 0 }, {}]);
      expect(checkGltfShape(json)).toEqual([]);
    });
  });

  describe('nodes, scenes and skins', () => {
    it.each<[string, Change, string]>([
      [
        'a child that does not exist',
        ['nodes.0.children', [1, 9]],
        'node 0: child 9 does not exist',
      ],
      ['children that are not a list', ['nodes.0.children', 1], 'node 0: children must be a list'],
      ['a mesh that does not exist', ['nodes.1.mesh', 4], 'node 1: mesh 4 does not exist'],
      ['a skin that does not exist', ['nodes.1.skin', 4], 'node 1: skin 4 does not exist'],
      ['a node name that is not text', ['nodes.0.name', 5], 'node 0: name must be text'],
      [
        'a matrix of 15 numbers',
        ['nodes.1.matrix', Array(15).fill(0)],
        'node 1: matrix must be 16 numbers',
      ],
      [
        'a translation of 2 numbers',
        ['nodes.0.translation', [0, 0]],
        'node 0: translation must be 3 numbers',
      ],
      [
        'a rotation of 3 numbers',
        ['nodes.0.rotation', [0, 0, 1]],
        'node 0: rotation must be 4 numbers',
      ],
      [
        'a scale with a string in it',
        ['nodes.0.scale', [1, 'x', 1]],
        'node 0: scale must be 3 numbers',
      ],
      [
        'a scale with a number that is not finite',
        ['nodes.0.scale', [1, Infinity, 1]],
        'node 0: scale must be 3 numbers',
      ],
      [
        'a scene node that does not exist',
        ['scenes.0.nodes', [0, 2]],
        'scene 0: node 2 does not exist',
      ],
      ['a joint that does not exist', ['skins.0.joints', [0, 5]], 'skin 0: joint 5 does not exist'],
      ['a skin without joints', ['skins.0.joints', undefined], 'skin 0: joints is missing'],
      ['joints that are not a list', ['skins.0.joints', 0], 'skin 0: joints must be a list'],
      [
        'an inverse bind accessor that does not exist',
        ['skins.0.inverseBindMatrices', 8],
        'skin 0: inverse bind matrices accessor 8 does not exist',
      ],
      ['a camera that does not exist', ['nodes.1.camera', 0], 'node 1: camera 0 does not exist'],
    ])('%s', (_name, [path, value], expected) => {
      const json = valid();
      set(json, path, value);
      expect(checkGltfShape(json)).toEqual([expected]);
    });

    it('accepts a camera that exists (control)', () => {
      const json = valid();
      set(json, 'cameras', [{ type: 'perspective' }]);
      set(json, 'nodes.1.camera', 0);
      expect(checkGltfShape(json)).toEqual([]);
    });

    it('reports a node that is its own child, and a loop of two', () => {
      const own = valid();
      set(own, 'nodes.0.children', [0, 1]);
      expect(checkGltfShape(own)).toEqual([
        'node 0 is its own ancestor (the node hierarchy has a cycle)',
      ]);
      const loop = valid();
      set(loop, 'nodes.1.children', [0]);
      expect(checkGltfShape(loop)).toEqual([
        'node 0 is its own ancestor (the node hierarchy has a cycle)',
      ]);
    });

    it('reports a node with two parents', () => {
      const json = valid();
      set(json, 'nodes', [
        { name: 'a', children: [2] },
        { name: 'b', children: [2] },
        { name: 'c' },
      ]);
      set(json, 'scenes', [{ nodes: [0, 1] }]);
      set(json, 'nodes.1.mesh', undefined);
      expect(checkGltfShape(json).filter((message) => message.includes('parents'))).toEqual([
        'node 2 has 2 parents',
      ]);
    });

    it('walks a chain of 200,000 nodes without overflowing the stack, and still finds a loop at its end', () => {
      const count = 200_000;
      const nodes = Array.from({ length: count }, (_, index) =>
        index + 1 < count ? { children: [index + 1] } : {},
      );
      const json = { asset: { version: '2.0' }, nodes };
      expect(checkGltfShape(json)).toEqual([]);
      (nodes[count - 1] as { children?: number[] }).children = [0];
      expect(checkGltfShape(json)).toEqual([
        'node 0 is its own ancestor (the node hierarchy has a cycle)',
      ]);
    });
  });

  describe('animations', () => {
    it.each<[string, Change, string]>([
      [
        'a sampler input that does not exist',
        ['animations.0.samplers.0.input', 9],
        'animation 0 sampler 0: input accessor 9 does not exist',
      ],
      [
        'a sampler output that does not exist',
        ['animations.0.samplers.0.output', 9],
        'animation 0 sampler 0: output accessor 9 does not exist',
      ],
      [
        'a sampler without an input',
        ['animations.0.samplers.0.input', undefined],
        'animation 0 sampler 0: input accessor is missing',
      ],
      [
        'a channel whose sampler does not exist',
        ['animations.0.channels.0.sampler', 3],
        'animation 0 channel 0: sampler 3 does not exist',
      ],
      [
        'a channel without a sampler',
        ['animations.0.channels.0.sampler', undefined],
        'animation 0 channel 0: sampler is missing',
      ],
      [
        'a channel aimed at a node that does not exist',
        ['animations.0.channels.0.target.node', 9],
        'animation 0 channel 0: target node 9 does not exist',
      ],
      [
        'a channel target that is not an object',
        ['animations.0.channels.0.target', 1],
        'animation 0 channel 0: target must be an object',
      ],
      [
        'a channel without a target',
        ['animations.0.channels.0.target', undefined],
        'animation 0 channel 0: target is missing',
      ],
      [
        'a channel target without a path',
        ['animations.0.channels.0.target.path', undefined],
        'animation 0 channel 0: target path must be translation, rotation, scale or weights',
      ],
      [
        'a channel target whose path animates nothing this pipeline knows',
        ['animations.0.channels.0.target.path', 'pointer'],
        'animation 0 channel 0: target path must be translation, rotation, scale or weights',
      ],
      [
        'channels that are not a list',
        ['animations.0.channels', {}],
        'animation 0: channels must be a list',
      ],
      [
        'no channels at all',
        ['animations.0.channels', undefined],
        'animation 0: channels must be a list',
      ],
      [
        'a sampler that is null',
        ['animations.0.samplers.0', null],
        'animation 0 sampler 0 must be an object',
      ],
      [
        'a sampler that is text',
        ['animations.0.samplers.0', 'x'],
        'animation 0 sampler 0 must be an object',
      ],
      [
        'a second sampler that is null',
        ['animations.0.samplers', [{ input: 2, output: 0 }, null]],
        'animation 0 sampler 1 must be an object',
      ],
      [
        'a second sampler whose output does not exist',
        [
          'animations.0.samplers',
          [
            { input: 2, output: 0 },
            { input: 2, output: 9 },
          ],
        ],
        'animation 0 sampler 1: output accessor 9 does not exist',
      ],
      [
        'a channel that is null',
        ['animations.0.channels.0', null],
        'animation 0 channel 0 must be an object',
      ],
      [
        'a channel that is a list',
        ['animations.0.channels.0', []],
        'animation 0 channel 0 must be an object',
      ],
    ])('%s', (_name, [path, value], expected) => {
      const json = valid();
      set(json, path, value);
      expect(checkGltfShape(json)).toEqual([expected]);
    });

    it.each([undefined, 'samplers', {}])(
      'fails samplers that are not a list (%j), next to the channels that then name none',
      (value) => {
        const json = valid();
        set(json, 'animations.0.samplers', value);
        expect(checkGltfShape(json)).toEqual([
          'animation 0: samplers must be a list',
          'animation 0 channel 0: sampler 0 does not exist',
        ]);
      },
    );

    it.each(['translation', 'rotation', 'scale', 'weights'])(
      'accepts a channel that animates %s (control)',
      (target) => {
        const json = valid();
        set(json, 'animations.0.channels.0.target.path', target);
        expect(checkGltfShape(json)).toEqual([]);
      },
    );
  });

  describe('materials, textures and images', () => {
    it.each<[string, string, string]>([
      [
        'base colour',
        'materials.0.pbrMetallicRoughness.baseColorTexture.index',
        'material 0 base colour: texture 5 does not exist',
      ],
      [
        'metallic roughness',
        'materials.0.pbrMetallicRoughness.metallicRoughnessTexture.index',
        'material 0 metallic roughness: texture 5 does not exist',
      ],
      ['normal', 'materials.0.normalTexture.index', 'material 0 normal: texture 5 does not exist'],
      [
        'occlusion',
        'materials.0.occlusionTexture.index',
        'material 0 occlusion: texture 5 does not exist',
      ],
      [
        'emissive',
        'materials.0.emissiveTexture.index',
        'material 0 emissive: texture 5 does not exist',
      ],
      [
        'tint mask',
        'materials.0.extensions.STANSWORLD_tint_mask.tintMaskTexture.index',
        'material 0 tint mask: texture 5 does not exist',
      ],
    ])('a %s texture that does not exist', (_name, path, expected) => {
      const json = valid();
      set(json, path, 5);
      expect(checkGltfShape(json)).toEqual([expected]);
    });

    it.each<[string, Change, string]>([
      [
        'a texture reference without an index',
        ['materials.0.normalTexture.index', undefined],
        'material 0 normal: texture is missing',
      ],
      [
        'a texture reference that is not an object',
        ['materials.0.normalTexture', 3],
        'material 0 normal: texture reference must be an object',
      ],
      [
        'a material name that is not text',
        ['materials.0.name', 1],
        'material 0: name must be text',
      ],
      [
        'an image behind KHR_texture_basisu that does not exist',
        ['textures.0.extensions.KHR_texture_basisu.source', 4],
        'texture 0: image 4 does not exist',
      ],
      [
        'a fallback image that does not exist',
        ['textures.0.source', 4],
        'texture 0: fallback image 4 does not exist',
      ],
      [
        'a fallback image at index zero that does not exist',
        ['images', []],
        'texture 0: image 0 does not exist',
      ],
      [
        'an image over a buffer view that does not exist',
        ['images.0.bufferView', 9],
        'image 0: buffer view 9 does not exist',
      ],
      [
        'a texture sampler that does not exist',
        ['textures.0.sampler', 0],
        'texture 0: sampler 0 does not exist',
      ],
      [
        'a texture sampler that is text',
        ['textures.0.sampler', 'x'],
        'texture 0: sampler x does not exist',
      ],
      [
        'a texture sampler below zero',
        ['textures.0.sampler', -1],
        'texture 0: sampler -1 does not exist',
      ],
      ['an image URI that is not text', ['images.0.uri', 12], 'image 0: uri must be text'],
      [
        'an image mime type that is not text',
        ['images.0.mimeType', 12],
        'image 0: mimeType must be text',
      ],
    ])('%s', (_name, [path, value], expected) => {
      const json = valid();
      set(json, path, value);
      expect(checkGltfShape(json)).toContain(expected);
    });

    it('accepts a texture whose sampler exists (control)', () => {
      const json = valid();
      set(json, 'samplers', [{ magFilter: 9729, wrapS: 10497 }]);
      set(json, 'textures.0.sampler', 0);
      expect(checkGltfShape(json)).toEqual([]);
    });
  });

  describe('the cap on findings', () => {
    const withBadNodes = (count: number) => {
      const json = valid();
      json.nodes = Array.from({ length: count }, () => ({ mesh: 9 }));
      return checkGltfShape(json);
    };

    it('reports the first 20 findings and says how many more there were', () => {
      const findings = withBadNodes(30);
      expect(findings).toHaveLength(21);
      expect(findings[0]).toBe('node 0: mesh 9 does not exist');
      expect(findings[19]).toBe('node 19: mesh 9 does not exist');
      expect(findings[20]).toBe('... and 10 more findings of this kind');
    });

    it('reports exactly 20 findings as they are, with no summary line', () => {
      const findings = withBadNodes(20);
      expect(findings).toHaveLength(20);
      expect(findings.at(-1)).toBe('node 19: mesh 9 does not exist');
    });

    it('says "1 more finding" for the 21st', () => {
      const findings = withBadNodes(21);
      expect(findings).toHaveLength(21);
      expect(findings[20]).toBe('... and 1 more finding of this kind');
    });
  });
});
