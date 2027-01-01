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
  extraDegenerate?: boolean;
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
  const positions = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0];
  const uvs = [0, 0, s, 0, s, s, 0, s];
  const indices = [0, 1, 2, 0, 2, 3];
  if (options.extraDegenerate) indices.push(0, 0, 0, 1, 1, 1);
  const primitive = doc
    .createPrimitive()
    .setAttribute('POSITION', accessor('VEC3', new Float32Array(positions)))
    .setIndices(accessor('SCALAR', new Uint32Array(indices)))
    .setMaterial(doc.createMaterial(material));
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

  it('skips degenerate triangles instead of diluting the density', () => {
    const doc = new Document();
    quad(doc, { extraDegenerate: true });
    expect(measureDensity(doc, sizes)[0]).toMatchObject({ pxPerMetre: 1024, triangles: 4 });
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
});
