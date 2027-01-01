import { Document, type Node } from '@gltf-transform/core';
import { describe, expect, it } from 'vitest';
import {
  type DensityMeasurement,
  type DensityRule,
  checkDensityCoverage,
  judgeDensity,
  measureDensity,
  reconcileDensity,
} from './density';
import type { GltfJson } from './gltfJson';

const sizes = new Map([
  ['skin_face', { width: 2048, height: 2048 }],
  ['cloth', { width: 2048, height: 2048 }],
  ['wide', { width: 2048, height: 512 }],
]);

interface QuadOptions {
  node?: string;
  material?: string;
  /** Side of the UV square on a unit texture; the quad is 1 m x 1 m, so density = size * side. */
  uvSide?: number;
  scale?: [number, number, number];
  skinned?: boolean;
  uvs?: boolean;
  /** Three more triangles without surface: two repeat a corner, one has corners on a line. */
  extraDegenerate?: boolean;
  /** The four corners (x, y, z each) in place of the flat unit square. */
  corners?: number[];
  /** Write the six corners of the two triangles out instead of indexing four vertices. */
  unindexed?: boolean;
  /** Needs `unindexed`: the second triangle's texture is mirrored, so its UV winding is reversed. */
  mirrorSecond?: boolean;
}

function quad(doc: Document, options: QuadOptions = {}): Node {
  const { node = 'body_lod0', material = 'skin_face', uvSide = 0.5 } = options;
  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();
  const accessor = (type: 'VEC2' | 'VEC3' | 'SCALAR', array: Float32Array | Uint32Array) =>
    doc
      .createAccessor()
      .setType(type)
      .setArray(array as never)
      .setBuffer(buffer);
  const s = uvSide;
  let positions = [...(options.corners ?? [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0])];
  let uvs = [0, 0, s, 0, s, s, 0, s];
  const indices = [0, 1, 2, 0, 2, 3];
  if (options.extraDegenerate) {
    // The fifth vertex continues the line through the first two but has its own UV, so the
    // triangle 0, 1, 4 covers texture and no surface.
    positions.push(2, 0, 0);
    uvs.push(0, s);
    indices.push(0, 0, 0, 1, 1, 1, 0, 1, 4);
  }
  if (options.unindexed) {
    positions = indices.flatMap((i) => positions.slice(i * 3, i * 3 + 3));
    uvs = indices.flatMap((i) => uvs.slice(i * 2, i * 2 + 2));
    if (options.mirrorSecond) uvs.splice(8, 4, uvs[10], uvs[11], uvs[8], uvs[9]);
  }
  const primitive = doc
    .createPrimitive()
    .setAttribute('POSITION', accessor('VEC3', new Float32Array(positions)))
    .setMaterial(doc.createMaterial(material));
  if (!options.unindexed) primitive.setIndices(accessor('SCALAR', new Uint32Array(indices)));
  if (options.uvs !== false)
    primitive.setAttribute('TEXCOORD_0', accessor('VEC2', new Float32Array(uvs)));
  const holder = doc
    .createNode(node)
    .setMesh(doc.createMesh(node).addPrimitive(primitive))
    .setScale(options.scale ?? [1, 1, 1]);
  if (options.skinned) holder.setSkin(doc.createSkin());
  return holder;
}

describe('G9 measureDensity', () => {
  it('reads texture size times the UV side for a 1 m quad', () => {
    const doc = new Document();
    quad(doc);
    expect(measureDensity(doc, sizes)).toEqual([
      { node: 'body_lod0', band: 'lod0', material: 'skin_face', pxPerMetre: 1024, triangles: 2 },
    ]);
  });

  it('measures world space for a scaled prop (area doubles, density falls by sqrt 2)', () => {
    const doc = new Document();
    quad(doc, { scale: [2, 1, 1] });
    expect(measureDensity(doc, sizes)[0].pxPerMetre).toBe(724.1);
  });

  it('ignores the node transform of a skinned mesh (bind space)', () => {
    const doc = new Document();
    quad(doc, { scale: [2, 2, 2], skinned: true });
    expect(measureDensity(doc, sizes)[0].pxPerMetre).toBe(1024);
  });

  it('uses the geometric mean of a non-square texture', () => {
    const doc = new Document();
    quad(doc, { material: 'wide' });
    expect(measureDensity(doc, sizes)[0].pxPerMetre).toBe(512);
  });

  it('skips triangles without surface instead of letting their UV area raise the density', () => {
    const doc = new Document();
    quad(doc, { extraDegenerate: true });
    // All five triangles are counted; the line-shaped one would add 0.125 of UV area (1254 px/m)
    expect(measureDensity(doc, sizes)[0]).toMatchObject({ pxPerMetre: 1024, triangles: 5 });
  });

  it('does not mistake a very small quad for a degenerate one', () => {
    const doc = new Document();
    quad(doc, { scale: [1e-5, 1e-5, 1e-5] });
    expect(measureDensity(doc, sizes)[0].pxPerMetre).toBe(102_400_000);
  });

  it('measures a primitive without indices', () => {
    const doc = new Document();
    quad(doc, { unindexed: true });
    expect(measureDensity(doc, sizes)[0]).toMatchObject({ pxPerMetre: 1024, triangles: 2 });
  });

  it('adds the UV area of a mirrored triangle instead of subtracting it', () => {
    const doc = new Document();
    quad(doc, { unindexed: true, mirrorSecond: true });
    expect(measureDensity(doc, sizes)[0]).toMatchObject({ pxPerMetre: 1024, triangles: 2 });
  });

  it('applies the whole world matrix: rotation and uneven scale of the node and of its parent', () => {
    const doc = new Document();
    // A tilted quad, so that the z terms count. Rotation, scale and translation are composed as
    // T * R * S, parent times child; the 870.9 comes from an independent calculation in Python.
    // The node's own matrix alone gives 845.2, and a transposed matrix entry gives 733.3.
    const holder = quad(doc, { corners: [0, 0, 0, 1, 0, 0.3, 1, 1, 0.5, 0, 1, 0.2] })
      .setTranslation([5, -3, 2])
      .setRotation([
        0.14498851137041008, -0.28997702274082016, 0.28997702274082016, 0.9004471023526769,
      ])
      .setScale([1.5, 0.8, 2.2]);
    doc
      .createNode('rig')
      .setTranslation([-1, 4, 2])
      .setRotation([
        -0.19701347110755968, -0.09850673555377984, 0.19701347110755968, 0.955336489125606,
      ])
      .setScale([1, 2, 0.5])
      .addChild(holder);
    expect(measureDensity(doc, sizes)[0].pxPerMetre).toBe(870.9);
  });

  it('reports 0 px/m for a primitive without UVs', () => {
    const doc = new Document();
    quad(doc, { uvs: false });
    expect(measureDensity(doc, sizes)[0].pxPerMetre).toBe(0);
  });

  it('does not measure a material with no known texture size', () => {
    const doc = new Document();
    quad(doc, { material: 'untextured' });
    expect(measureDensity(doc, sizes)).toEqual([]);
  });

  it('gives a node outside the LOD naming a null band', () => {
    const doc = new Document();
    quad(doc, { node: 'lantern' });
    expect(measureDensity(doc, sizes)[0].band).toBeNull();
  });
});

describe('G9 judgeDensity', () => {
  const rules: DensityRule[] = [
    { material: /^skin_/, min: { lodH: 768, lod0: 384 } },
    { material: /^cloth$/, min: { lod0: 256 } },
  ];

  it('passes at exactly the minimum (false-positive control)', () => {
    const doc = new Document();
    quad(doc, { uvSide: 0.1875 });
    const [face] = measureDensity(doc, sizes);
    expect(face.pxPerMetre).toBe(384);
    expect(judgeDensity([face], rules)).toEqual([]);
  });

  it('fails a low-density face island next to a good cloth island', () => {
    const doc = new Document();
    quad(doc, { node: 'body_lod0', material: 'skin_face', uvSide: 0.05 });
    quad(doc, { node: 'top_lod0', material: 'cloth', uvSide: 0.5 });
    expect(judgeDensity(measureDensity(doc, sizes), rules)).toEqual([
      '"body_lod0" material "skin_face": 102.4 px/m is below the 384 px/m minimum for lod0',
    ]);
  });

  it('fails 100 px/m cloth', () => {
    const doc = new Document();
    quad(doc, { material: 'cloth', node: 'top_lod0', uvSide: 100 / 2048 });
    expect(judgeDensity(measureDensity(doc, sizes), rules)).toEqual([
      '"top_lod0" material "cloth": 100 px/m is below the 256 px/m minimum for lod0',
    ]);
  });

  it('ignores a band without a minimum and a node outside the LOD naming', () => {
    const doc = new Document();
    quad(doc, { node: 'body_lod1', uvSide: 0.01 });
    quad(doc, { node: 'lantern', uvSide: 0.01 });
    expect(judgeDensity(measureDensity(doc, sizes), rules)).toEqual([]);
  });

  it('holds the hero band to its own, higher minimum', () => {
    const doc = new Document();
    quad(doc, { node: 'body_lodH', uvSide: 0.25 });
    const [hero] = measureDensity(doc, sizes);
    expect(hero).toMatchObject({ band: 'lodH', pxPerMetre: 512 });
    expect(judgeDensity([hero], rules)).toEqual([
      '"body_lodH" material "skin_face": 512 px/m is below the 768 px/m minimum for lodH',
    ]);
  });

  describe('a recorded band is not trusted: the band of the node name decides', () => {
    const record = (band: DensityMeasurement['band'], node = 'body_lod0'): DensityMeasurement => ({
      node,
      band,
      material: 'skin_face',
      pxPerMetre: 0,
      triangles: 2,
    });
    const failing = [
      '"body_lod0" material "skin_face": 0 px/m is below the 384 px/m minimum for lod0',
    ];

    it.each<[string, DensityMeasurement['band']]>([
      ['the band that is right', 'lod0'],
      ['no band', null],
      ['a band without a minimum', 'lod1'],
      ['the hero band', 'lodH'],
    ])('judges a weak node at lod0 when the record says %s', (_name, band) => {
      expect(judgeDensity([record(band)], rules)).toEqual(failing);
    });

    it('does not judge a node outside the LOD naming, whatever band the record gives it', () => {
      expect(judgeDensity([record('lod0', 'lantern')], rules)).toEqual([]);
    });
  });
});

const measured = (
  node: string,
  material: string,
  band: DensityMeasurement['band'] = 'lod0',
): DensityMeasurement => ({ node, band, material, pxPerMetre: 500, triangles: 10 });

describe('G9 checkDensityCoverage', () => {
  const rules: DensityRule[] = [
    { material: /^skin_/, min: { lodH: 768, lod0: 384 } },
    { material: /^cloth$/, min: { lod0: 256 } },
  ];
  const all = [
    measured('body_lodH', 'skin_face', 'lodH'),
    measured('body_lod0', 'skin_face'),
    measured('top_lod0', 'cloth'),
  ];

  it('passes when every band of every rule has a measurement (false-positive control)', () => {
    expect(checkDensityCoverage(all, rules)).toEqual([]);
  });

  it('fails a pack that lost every measurement, one finding per rule and band', () => {
    expect(checkDensityCoverage([], rules)).toEqual([
      'no texel density was measured for materials matching /^skin_/ in lodH (the minimum is 768 px/m)',
      'no texel density was measured for materials matching /^skin_/ in lod0 (the minimum is 384 px/m)',
      'no texel density was measured for materials matching /^cloth$/ in lod0 (the minimum is 256 px/m)',
    ]);
  });

  it('names the band that has no measurement, and only that band', () => {
    expect(checkDensityCoverage(all.slice(1), rules)).toEqual([
      'no texel density was measured for materials matching /^skin_/ in lodH (the minimum is 768 px/m)',
    ]);
  });

  it('does not count another material, another band, or a node outside the LOD naming', () => {
    const others = [
      measured('top_lod0', 'cloth'),
      measured('body_lod1', 'skin_face', 'lod1'),
      measured('lantern', 'skin_face', null),
    ];
    expect(checkDensityCoverage(others, rules)).toEqual([
      'no texel density was measured for materials matching /^skin_/ in lodH (the minimum is 768 px/m)',
      'no texel density was measured for materials matching /^skin_/ in lod0 (the minimum is 384 px/m)',
    ]);
  });

  it('asks for nothing from a band without a minimum', () => {
    expect(checkDensityCoverage([], [{ material: /^a/, min: { lod0: undefined } }])).toEqual([]);
  });

  it('counts a measurement for the band of its node name, whatever band the manifest records', () => {
    const blanked = all.map((entry) => ({ ...entry, band: null }));
    expect(checkDensityCoverage(blanked, rules)).toEqual([]);
  });

  it('does not count a measurement whose recorded band was edited to fill a band its node is not in', () => {
    const edited = [
      measured('body_lod1', 'skin_face', 'lodH'),
      measured('body_lod0', 'skin_face'),
      measured('top_lod0', 'cloth'),
    ];
    expect(checkDensityCoverage(edited, rules)).toEqual([
      'no texel density was measured for materials matching /^skin_/ in lodH (the minimum is 768 px/m)',
    ]);
  });
});

describe('G9 reconcileDensity', () => {
  /** A pack with one node per entry; `undefined` stands for a primitive without a material. */
  function pack(...nodes: [name: string, materials: (string | undefined)[]][]): GltfJson {
    const names = [...new Set(nodes.flatMap(([, list]) => list))].filter(
      (name): name is string => name !== undefined,
    );
    return {
      nodes: nodes.map(([name], index) => ({ name, mesh: index })),
      meshes: nodes.map(([, list]) => ({
        primitives: list.map((material) => ({
          attributes: { POSITION: 0 },
          ...(material === undefined ? {} : { material: names.indexOf(material) }),
        })),
      })),
      materials: names.map((name) => ({ name })),
    };
  }

  it('finds nothing when every primitive has exactly one measurement (false-positive control)', () => {
    const json = pack(['body_lod0', ['skin', 'cloth', 'cloth']], ['hair_lod0', ['hair']]);
    const recorded = [
      measured('body_lod0', 'skin'),
      measured('body_lod0', 'cloth'),
      measured('body_lod0', 'cloth'),
      measured('hair_lod0', 'hair'),
    ];
    expect(reconcileDensity(json, recorded)).toEqual([]);
  });

  it('finds a primitive that has no measurement', () => {
    expect(reconcileDensity(pack(['body_lod0', ['skin']]), [])).toEqual([
      '"body_lod0" material "skin": the pack has 1 primitive and the manifest records 0 density measurements',
    ]);
  });

  it('finds a measurement for a node or a material the pack does not have', () => {
    const json = pack(['body_lod0', ['skin']]);
    expect(
      reconcileDensity(json, [
        measured('body_lod0', 'skin'),
        measured('ghost_lod0', 'skin'),
        measured('body_lod0', 'cloth'),
      ]),
    ).toEqual([
      '"ghost_lod0" material "skin": the pack has 0 primitives and the manifest records 1 density measurement',
      '"body_lod0" material "cloth": the pack has 0 primitives and the manifest records 1 density measurement',
    ]);
  });

  it('counts per node and material: two primitives of one material need two measurements', () => {
    const json = pack(['body_lod0', ['cloth', 'cloth']]);
    expect(reconcileDensity(json, [measured('body_lod0', 'cloth')])).toEqual([
      '"body_lod0" material "cloth": the pack has 2 primitives and the manifest records 1 density measurement',
    ]);
    expect(
      reconcileDensity(json, [
        measured('body_lod0', 'cloth'),
        measured('body_lod0', 'cloth'),
        measured('body_lod0', 'cloth'),
      ]),
    ).toEqual([
      '"body_lod0" material "cloth": the pack has 2 primitives and the manifest records 3 density measurements',
    ]);
  });

  it('measures two nodes that share one mesh separately', () => {
    const json: GltfJson = {
      nodes: [
        { name: 'a_lod0', mesh: 0 },
        { name: 'b_lod0', mesh: 0 },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      materials: [{ name: 'skin' }],
    };
    expect(
      reconcileDensity(json, [measured('a_lod0', 'skin'), measured('b_lod0', 'skin')]),
    ).toEqual([]);
    expect(reconcileDensity(json, [measured('a_lod0', 'skin')])).toEqual([
      '"b_lod0" material "skin": the pack has 1 primitive and the manifest records 0 density measurements',
    ]);
  });

  it('leaves a primitive without a material to the binding gate, and nodes without a mesh alone', () => {
    const json: GltfJson = {
      ...pack(['body_lod0', ['skin', undefined]]),
      nodes: [{ name: 'body_lod0', mesh: 0 }, { name: 'Parts' }, {}],
    };
    expect(reconcileDensity(json, [measured('body_lod0', 'skin')])).toEqual([]);
  });

  describe('the recorded band', () => {
    const json = pack(['body_lod0', ['skin']], ['lantern', ['skin']]);
    const honest = [measured('body_lod0', 'skin'), measured('lantern', 'skin', null)];

    it('is accepted when it is the band of the node name, or none for a node outside the naming (control)', () => {
      expect(reconcileDensity(json, honest)).toEqual([]);
    });

    it.each<[string, DensityMeasurement['band'], string]>([
      ['another band', 'lod1', 'lod1'],
      ['the hero band', 'lodH', 'lodH'],
      ['no band', null, 'none'],
    ])('finds %s recorded for a node that the name puts in lod0', (_name, band, said) => {
      expect(reconcileDensity(json, [measured('body_lod0', 'skin', band), honest[1]])).toEqual([
        `"body_lod0" material "skin": the manifest records band ${said}, but the node name says lod0`,
      ]);
    });

    it('finds a band recorded for a node outside the LOD naming', () => {
      expect(reconcileDensity(json, [honest[0], measured('lantern', 'skin', 'lod0')])).toEqual([
        '"lantern" material "skin": the manifest records band lod0, but the node name says none',
      ]);
    });

    it('is reported once per node and material, after the count findings', () => {
      expect(
        reconcileDensity(json, [
          measured('body_lod0', 'skin', 'lod1'),
          measured('body_lod0', 'skin', 'lod1'),
          honest[1],
        ]),
      ).toEqual([
        '"body_lod0" material "skin": the pack has 1 primitive and the manifest records 2 density measurements',
        '"body_lod0" material "skin": the manifest records band lod1, but the node name says lod0',
      ]);
    });
  });
});
