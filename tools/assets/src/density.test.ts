import { Document, type Node } from '@gltf-transform/core';
import { describe, expect, it } from 'vitest';
import { type DensityRule, judgeDensity, measureDensity } from './density';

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
});
