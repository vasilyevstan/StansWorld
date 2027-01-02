import { describe, expect, it } from 'vitest';
import { readDecodedPack } from '../decodedPack';
import { evaluatePose } from '../poseEvaluator';
import { poseGateDocument, withFirstNode } from '../poseGateTesting';
import {
  EyeProbe,
  VIEWS,
  dilate,
  occludes,
  rasterise,
  viewBasis,
  withPivotShift,
  type Tri,
  TAG_EYE_L,
  TAG_OTHER,
} from './poseEyes';

const basisFront = viewBasis([0, 1, 0], [0, 0, 1], 0, 0);
const camera = { centre: [0, 0, 0] as [number, number, number], ...basisFront };

// A triangle facing +Z (the camera), counter-clockwise seen from +Z, covering x,y in [0, 10] mm.
const quad = (z: number, tag: number): Tri[] => [
  { a: [0, 0, z], b: [0.01, 0, z], c: [0, 0.01, z], tag },
  { a: [0.01, 0, z], b: [0.01, 0.01, z], c: [0, 0.01, z], tag },
];

describe('rasterise', () => {
  const raster = (tris: Tri[]) => rasterise(tris, camera, 20, 0.5);
  const at = (r: ReturnType<typeof raster>, xMm: number, yMm: number) => {
    const i = Math.floor((yMm + 20) / 0.5);
    const j = Math.floor((xMm + 20) / 0.5);
    return r.tag[i * r.size + j];
  };

  it('puts a face in the pixels it covers and nowhere else', () => {
    const r = raster(quad(0, TAG_EYE_L));
    expect(at(r, 5, 5)).toBe(TAG_EYE_L);
    expect(at(r, -5, -5)).toBe(0);
    expect(at(r, 15, 5)).toBe(0);
  });

  it('keeps the face nearest the camera', () => {
    const r = raster([...quad(0, TAG_EYE_L), ...quad(0.002, TAG_OTHER)]);
    expect(at(r, 5, 5)).toBe(TAG_OTHER);
    const reversed = raster([...quad(0.002, TAG_OTHER), ...quad(0, TAG_EYE_L)]);
    expect(at(reversed, 5, 5)).toBe(TAG_OTHER);
    const behind = raster([...quad(0, TAG_EYE_L), ...quad(-0.002, TAG_OTHER)]);
    expect(at(behind, 5, 5)).toBe(TAG_EYE_L);
  });

  it('culls faces that look away from the camera', () => {
    const flipped = quad(0.002, TAG_OTHER).map((t) => ({ ...t, b: t.c, c: t.b }));
    const r = raster([...quad(0, TAG_EYE_L), ...flipped]);
    expect(at(r, 5, 5)).toBe(TAG_EYE_L);
  });

  it('ignores faces outside the window without failing', () => {
    const far = quad(0, TAG_OTHER).map((t) => ({
      ...t,
      a: [t.a[0] + 1, t.a[1], t.a[2]] as [number, number, number],
      b: [t.b[0] + 1, t.b[1], t.b[2]] as [number, number, number],
      c: [t.c[0] + 1, t.c[1], t.c[2]] as [number, number, number],
    }));
    const r = raster(far);
    expect(r.tag.every((v) => v === 0)).toBe(true);
  });
});

describe('dilate', () => {
  it('grows a single pixel by the radius in every direction and no further', () => {
    const size = 9;
    const mask = new Uint8Array(size * size);
    mask[4 * size + 4] = 1;
    const out = dilate(mask, size, 2);
    expect(out[4 * size + 6]).toBe(1);
    expect(out[4 * size + 7]).toBe(0);
    expect(out[2 * size + 4]).toBe(1);
    expect(out[1 * size + 4]).toBe(0);
    expect(out[6 * size + 6]).toBe(1);
  });
});

describe('viewBasis', () => {
  it('looks from the front at yaw 0, and turns about the head up axis', () => {
    expect(basisFront.dir.map((v) => Math.round(v * 1e6) / 1e6)).toEqual([0, 0, 1]);
    const yawed = viewBasis([0, 1, 0], [0, 0, 1], 30, 0);
    expect(yawed.dir[1]).toBeCloseTo(0, 9);
    expect(Math.abs(Math.atan2(yawed.dir[0], yawed.dir[2]) * (180 / Math.PI))).toBeCloseTo(30, 6);
    const up = viewBasis([0, 1, 0], [0, 0, 1], 0, 30);
    expect(up.dir[1]).toBeCloseTo(Math.sin(Math.PI / 6), 9);
    const down = viewBasis([0, 1, 0], [0, 0, 1], 0, -20);
    expect(down.dir[1]).toBeLessThan(0);
  });

  it('is right handed: right x up = dir', () => {
    const b = viewBasis([0, 1, 0], [0, 0, 1], 30, 20);
    const [r, u] = [b.right, b.up];
    const cross = [r[1] * u[2] - r[2] * u[1], r[2] * u[0] - r[0] * u[2], r[0] * u[1] - r[1] * u[0]];
    cross.forEach((v, i) => expect(v).toBeCloseTo(b.dir[i], 9));
  });
});

describe('withPivotShift', () => {
  const pack = readDecodedPack(poseGateDocument());
  const shifted = withPivotShift(pack, [0, 0.01, 0]);
  const lid = pack.nodes.findIndex((n) => n.name.startsWith('j22'));
  const head = pack.nodes.findIndex((n) => n.name.startsWith('j05'));

  it('moves the lid pivots and no other joint', () => {
    for (const joint of ['j22', 'j23', 'j24', 'j25']) {
      const i = pack.nodes.findIndex((n) => n.name.startsWith(joint));
      expect(shifted.nodes[i].translation[1] - pack.nodes[i].translation[1]).toBeCloseTo(0.01, 9);
    }
    expect(shifted.nodes[lid].translation[1] - pack.nodes[lid].translation[1]).toBeCloseTo(0.01, 9);
    expect(shifted.nodes[head].translation).toEqual(pack.nodes[head].translation);
  });

  it('leaves the rest pose where it was, so only the turning changes', () => {
    const before = evaluatePose(pack, null, 0);
    const after = evaluatePose(shifted, null, 0);
    before.forEach((mesh, m) =>
      mesh.positions.forEach((p, i) =>
        p.forEach((v, k) => expect(after[m].positions[i][k]).toBeCloseTo(v, 5)),
      ),
    );
  });

  it('keeps the rest pose on a pack whose mesh units are not metres (meshopt quantisation)', () => {
    const quantised: typeof pack = {
      ...pack,
      meshes: pack.meshes.map((mesh) => ({
        ...mesh,
        primitives: mesh.primitives.map((prim) => ({
          ...prim,
          positions: prim.positions.map((v) => v * 1.6),
        })),
      })),
      skins: pack.skins.map((skin) => {
        const inverseBind = Float64Array.from(skin.inverseBind);
        for (let j = 0; j < inverseBind.length; j += 16)
          for (let c = 0; c < 12; c++) inverseBind[j + c] /= 1.6;
        return { ...skin, inverseBind };
      }),
    };
    const before = evaluatePose(quantised, null, 0);
    const after = evaluatePose(withPivotShift(quantised, [0.01, 0.01, 0.01]), null, 0);
    before.forEach((mesh, m) =>
      mesh.positions.forEach((p, i) =>
        p.forEach((v, k) => expect(after[m].positions[i][k]).toBeCloseTo(v, 5)),
      ),
    );
  });
});

describe('occludes', () => {
  it('lets only opaque faces hide an eye', () => {
    expect(occludes('OPAQUE')).toBe(true);
    expect(occludes('MASK')).toBe(false);
    expect(occludes('BLEND')).toBe(false);
  });
});

describe('VIEWS', () => {
  it('are the five views the C1 limit was measured with (front, yaw +/-30, up 30, down 20)', () => {
    expect(VIEWS).toEqual([
      { name: 'front', yaw: 0, pitch: 0 },
      { name: 'yaw+30', yaw: 30, pitch: 0 },
      { name: 'yaw-30', yaw: -30, pitch: 0 },
      { name: 'up30', yaw: 0, pitch: 30 },
      { name: 'down20', yaw: 0, pitch: -20 },
    ]);
  });
});

describe('EyeProbe finds the head by exact name (RV1)', () => {
  const real = () => readDecodedPack(poseGateDocument());

  it('measures the same with an unskinned j05 decoy at node 0', () => {
    const plain = new EyeProbe(real()).measure('sleep', 0);
    const decoyed = new EyeProbe(withFirstNode(real(), 'j05_decoy', [0, 3, 0])).measure('sleep', 0);
    expect(plain.some((v) => v.visible > 0)).toBe(true);
    expect(decoyed).toEqual(plain);
  });

  it('fails a pack with no j05_head and one with two', () => {
    const none = withFirstNode(real(), 'j05_decoy');
    none.nodes.find((n) => n.name === 'j05_head')!.name = 'j05_neck';
    expect(() => new EyeProbe(none)).toThrow(/j05_head/);
    expect(() => new EyeProbe(withFirstNode(real(), 'j05_head'))).toThrow(/j05_head/);
  });
});

describe('EyeProbe.measure uses the occluder filter', () => {
  const pack = readDecodedPack(poseGateDocument());
  const withLidMode = (alphaMode: 'OPAQUE' | 'MASK' | 'BLEND'): typeof pack => ({
    ...pack,
    meshes: pack.meshes.map((mesh) =>
      mesh.name === 'body__eyelids_lod0'
        ? { ...mesh, primitives: mesh.primitives.map((p) => ({ ...p, alphaMode })) }
        : mesh,
    ),
  });
  const open = new EyeProbe(pack).measure('idle', 0);
  const visible = (alphaMode: 'OPAQUE' | 'MASK' | 'BLEND') =>
    new EyeProbe(withLidMode(alphaMode)).measure('sleep', 0).map((v) => v.visible);

  it('lets a closed BLEND or MASK lid leave the eye visible and an OPAQUE one hide it', () => {
    const openPixels = open.map((v) => v.visible);
    expect(visible('BLEND')).toEqual(openPixels);
    expect(visible('MASK')).toEqual(openPixels);
    visible('OPAQUE').forEach((v, i) => expect(v).toBeLessThan(openPixels[i]));
  });
});
