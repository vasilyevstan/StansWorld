import { describe, expect, it } from 'vitest';
import type { DecodedPack } from '../decodedPack';
import { LOD1_LID_JOINTS, LOD1_LID_PER_JOINT, LOD1_LID_VERTICES, checkLod1Lids } from './poseGuard';

const NAMES = [...LOD1_LID_JOINTS, 'j05_head', 'j30_tail_1'];

/** One vertex per entry: the joint that carries it, and optionally a second joint with a smaller weight. */
type Vertex = string | [string, string];

const lidVertices = (): Vertex[] =>
  LOD1_LID_JOINTS.flatMap((joint) => Array.from({ length: LOD1_LID_PER_JOINT }, () => joint));
const head = (): Vertex[] => [...lidVertices(), 'j05_head', 'j05_head', 'j30_tail_1'];

/** The 3 x 3 patch of nine vertices from `first`: four quads, eight triangles. */
const patchQuads = (first: number): number[] =>
  [0, 1, 3, 4].flatMap((cell) => {
    const a = first + cell;
    return [a, a + 1, a + 3, a + 1, a + 4, a + 3];
  });

/** Triangles for every aligned run of nine vertices carried by one lid joint, as the lod1 eye patches are. */
function patchTriangles(vertices: Vertex[]): number[] {
  const lead = (vertex: Vertex) => (Array.isArray(vertex) ? vertex[0] : vertex);
  const out: number[] = [];
  for (let first = 0; first + 9 <= vertices.length; first += 9) {
    const joint = lead(vertices[first]);
    if (
      (LOD1_LID_JOINTS as readonly string[]).includes(joint) &&
      vertices.slice(first, first + 9).every((vertex) => lead(vertex) === joint)
    )
      out.push(...patchQuads(first));
  }
  return out;
}

/** A skin of the given joints and named meshes, each with the given vertices. */
function pack(
  skinJoints: readonly string[],
  meshes: Record<string, Vertex[]>,
  withSkin = true,
): DecodedPack {
  const nodes = skinJoints.map((joint) => ({
    name: joint,
    parent: -1,
    translation: [0, 0, 0] as [number, number, number],
    rotation: [0, 0, 0, 1] as [number, number, number, number],
    scale: [1, 1, 1] as [number, number, number],
  }));
  return {
    nodes,
    skins: [
      {
        joints: skinJoints.map((_, i) => i),
        inverseBind: new Float64Array(skinJoints.length * 16),
      },
    ],
    meshes: Object.entries(meshes).map(([name, vertices]) => {
      const joints = new Uint16Array(vertices.length * 4);
      const weights = new Float32Array(vertices.length * 4);
      vertices.forEach((vertex, v) => {
        const [first, second] = Array.isArray(vertex) ? vertex : [vertex, undefined];
        joints[v * 4] = Math.max(0, skinJoints.indexOf(first));
        weights[v * 4] = 1;
        if (second) {
          joints[v * 4 + 1] = Math.max(0, skinJoints.indexOf(second));
          weights[v * 4 + 1] = 0.25;
        }
      });
      return {
        node: 0,
        name,
        skin: withSkin ? 0 : -1,
        primitives: [
          {
            positions: new Float32Array(vertices.length * 3),
            joints,
            weights,
            indices: Uint32Array.from(patchTriangles(vertices)),
            material: 'atlas',
            alphaMode: 'OPAQUE' as const,
            alphaCutoff: 0.5,
          },
        ],
      };
    }),
    animations: [],
  };
}

const findings = (doc: DecodedPack): string => checkLod1Lids(doc).join('\n');

describe('the lod1 eyelid guard (L59)', () => {
  it('pins the constants: four patches of nine vertices', () => {
    expect(LOD1_LID_VERTICES).toBe(36);
    expect(LOD1_LID_PER_JOINT).toBe(9);
    expect([...LOD1_LID_JOINTS]).toEqual([
      'j22_lid_up_l',
      'j23_lid_lo_l',
      'j24_lid_up_r',
      'j25_lid_lo_r',
    ]);
  });

  it('passes lod1 lids that are faces of the head primitive, with lid weights', () => {
    expect(checkLod1Lids(pack(NAMES, { head_lod1: head() }))).toEqual([]);
  });

  it('passes the detail lids at lod0 and lodH, which carry lid weights legitimately', () => {
    const lids = lidVertices();
    expect(
      checkLod1Lids(
        pack(NAMES, {
          head_lod1: head(),
          body__eyelids_lod0: lids,
          body__eyelids_lodH: lids,
          head_lod0: ['j05_head'],
        }),
      ),
    ).toEqual([]);
  });

  it.each(LOD1_LID_JOINTS)('fails when the lod1 skin drops %s', (joint) => {
    const skin = NAMES.filter((name) => name !== joint);
    const vertices = head().filter((vertex) => vertex !== joint);
    expect(findings(pack(skin, { head_lod1: vertices }))).toContain(`skin has no ${joint}`);
  });

  it('fails when the lod1 patches are gone: no weight on j25, its nine vertices back on the head joint', () => {
    const vertices = head().map((vertex) => (vertex === 'j25_lid_lo_r' ? 'j05_head' : vertex));
    const out = findings(pack(NAMES, { head_lod1: vertices }));
    expect(out).toContain('27 lid-weighted');
    expect(out).toContain('0 on j25_lid_lo_r, expected 9');
    expect(out).not.toContain('on j22_lid_up_l');
  });

  it('fails when the patch weights were left on the head joint: all four counts are 0', () => {
    const vertices = head().map((vertex) => (vertex.includes('lid') ? 'j05_head' : vertex));
    const out = findings(pack(NAMES, { head_lod1: vertices }));
    expect(out).toContain('0 lid-weighted');
    for (const joint of LOD1_LID_JOINTS) expect(out).toContain(`0 on ${joint}, expected 9`);
  });

  it('fails with 35 lid vertices: one patch vertex fewer', () => {
    const vertices = head();
    vertices[0] = 'j05_head';
    const out = findings(pack(NAMES, { head_lod1: vertices }));
    expect(out).toContain('35 lid-weighted');
    expect(out).toContain('8 on j22_lid_up_l, expected 9');
  });

  it('fails with 37 lid vertices: a non-lid vertex given lid weight', () => {
    const vertices = [...head(), ['j05_head', 'j22_lid_up_l'] as Vertex];
    const out = findings(pack(NAMES, { head_lod1: vertices }));
    expect(out).toContain('37 lid-weighted');
    expect(out).toContain('10 on j22_lid_up_l, expected 9');
  });

  it('counts a vertex with two lid joints once in the total and once on each joint', () => {
    const vertices = head();
    vertices[0] = ['j22_lid_up_l', 'j23_lid_lo_l'];
    const out = findings(pack(NAMES, { head_lod1: vertices }));
    expect(out).not.toContain('lid-weighted');
    expect(out).toContain('10 on j23_lid_lo_l, expected 9');
    expect(out).not.toContain('on j22_lid_up_l');
  });

  it('fails an old-style fixture: a lod1 eyelids node carrying the weights, none on the head primitive', () => {
    const out = findings(
      pack(NAMES, { head_lod1: ['j05_head', 'j05_head'], body__eyelids_lod1: lidVertices() }),
    );
    expect(out).toContain('0 lid-weighted');
    expect(out).toContain('outside the lod1 body meshes');
  });

  it('counts weight, not a listed joint index: a zero weight does not carry the joint', () => {
    const doc = pack(NAMES, { head_lod1: head() });
    doc.meshes[0].primitives[0].weights[0] = 0;
    expect(findings(doc)).toContain('35 lid-weighted');
  });

  it('does not count a zero-weight slot that lists a lid joint (GA12)', () => {
    const doc = pack(NAMES, { head_lod1: head() });
    const primitive = doc.meshes[0].primitives[0];
    const v = head().length - 1;
    primitive.joints[v * 4 + 1] = NAMES.indexOf('j24_lid_up_r');
    primitive.weights[v * 4 + 1] = 0;
    expect(findings(doc)).toBe('');
  });

  it('counts the weight in any of the four influence slots', () => {
    const doc = pack(NAMES, { head_lod1: head() });
    const primitive = doc.meshes[0].primitives[0];
    const v = head().length - 1;
    primitive.joints[v * 4 + 3] = NAMES.indexOf('j24_lid_up_r');
    primitive.weights[v * 4 + 3] = 0.1;
    expect(findings(doc)).toContain('37 lid-weighted');
  });

  it.each(['head_lod2', 'head_lod0', 'body__eyelids_lod1', 'head'])(
    'fails lid weight on %s, which is not a lod1 body mesh',
    (name) => {
      const out = findings(pack(NAMES, { head_lod1: head(), [name]: ['j22_lid_up_l'] }));
      expect(out).toContain(`outside the lod1 body meshes: ${name}`);
    },
  );

  it('fails when there is no lod1 mesh at all', () => {
    expect(findings(pack(NAMES, { head_lod0: ['j05_head'] }))).toContain('no lod1 mesh');
  });

  it('does not let an unskinned lod1 mesh hide the lids', () => {
    expect(findings(pack(NAMES, { head_lod1: head() }, false))).toContain('no lod1 mesh');
  });

  describe('patch membership (RV2)', () => {
    it('passes the shipped structure: 36 = 4 x 9 lid vertices, 32 lid-only triangles in one primitive', () => {
      const doc = pack(NAMES, {
        head_lod1: head(),
        boots_lod1: ['j05_head', 'j05_head', 'j05_head'],
      });
      expect(checkLod1Lids(doc)).toEqual([]);
      expect(doc.meshes[0].primitives[0].indices.length / 3).toBe(32);
    });

    it('fails one lid influence moved to a vertex of another lod1 mesh', () => {
      const vertices = head();
      vertices[0] = 'j05_head';
      const doc = pack(NAMES, { head_lod1: vertices, boots_lod1: [['j05_head', 'j22_lid_up_l']] });
      const out = findings(doc);
      expect(out).toContain('lid weight in 2 primitives');
    });

    it('fails when the lid triangles are replaced by ordinary ones and the weights are untouched', () => {
      const doc = pack(NAMES, { head_lod1: head() });
      doc.meshes[0].primitives[0].indices = Uint32Array.from([36, 37, 38, 36, 37, 38]);
      const out = findings(doc);
      expect(out).toContain('0 lid-only triangles, expected 32');
      expect(out).toContain('not a corner of a lid-only triangle');
    });

    it('fails a lid vertex that no lid-only triangle uses', () => {
      const doc = pack(NAMES, { head_lod1: [...head(), 'j05_head'] });
      const primitive = doc.meshes[0].primitives[0];
      // Point one quad of the first patch at the last (non-lid) vertex: its corner vertex loses every lid-only triangle.
      const last = head().length;
      primitive.indices = Uint32Array.from(primitive.indices, (i) => (i === 0 ? last : i));
      const out = findings(doc);
      expect(out).toContain('not a corner of a lid-only triangle');
    });

    it('fails lid weight split over two primitives of the head mesh', () => {
      const doc = pack(NAMES, { head_lod1: head() });
      const [first] = doc.meshes[0].primitives;
      doc.meshes[0].primitives = [
        { ...first, indices: Uint32Array.from(first.indices.slice(0, 48)) },
        {
          ...first,
          joints: first.joints.slice(),
          weights: first.weights.slice(),
          indices: Uint32Array.from(first.indices.slice(48)),
        },
      ];
      expect(findings(doc)).toContain('lid weight in 2 primitives');
    });

    it('fails 33 lid-only triangles', () => {
      const doc = pack(NAMES, { head_lod1: head() });
      const primitive = doc.meshes[0].primitives[0];
      primitive.indices = Uint32Array.from([...primitive.indices, 0, 1, 3]);
      expect(findings(doc)).toContain('33 lid-only triangles, expected 32');
    });
  });
});
