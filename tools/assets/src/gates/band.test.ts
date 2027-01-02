import { describe, expect, it } from 'vitest';
import { SLEEP_BAND_SPECS } from '@stansworld/characters';
import type { DecodedMesh, DecodedNode, DecodedPack } from '../decodedPack';
import { worldMatrices } from '../poseEvaluator';
import {
  BAND_POSE,
  CLEARANCE_MIN_DEG,
  RIM_AGREEMENT_M,
  STANDOFF_M,
  VISIBLE_MIN,
  copyFacingDeg,
  hardwareClearanceDeg,
  headSkinMatrix,
  judgeClearance,
  judgeFacing,
  judgePoseFixture,
  judgeRim,
  judgeVisible,
  readRim,
  checkBandGates,
  visibleFraction,
} from './band';

const spec = SLEEP_BAND_SPECS[1];
const RAD = Math.PI / 180;

const node = (
  name: string,
  parent: number,
  t: [number, number, number] = [0, 0, 0],
): DecodedNode => ({
  name,
  parent,
  translation: t,
  rotation: [0, 0, 0, 1],
  scale: [1, 1, 1],
});

// Vertices of a ring at radius r, angle degrees from the face, at the given heights.
const ring = (r: number, ys: number[], fromDeg = 0, toDeg = 360, steps = 72): number[] => {
  const out: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = (fromDeg + ((toDeg - fromDeg) * i) / steps) * RAD;
    for (const y of ys) out.push(r * Math.sin(a), y, r * Math.cos(a));
  }
  return out;
};

const mesh = (
  name: string,
  node: number,
  positions: number[],
  alphaMode: 'OPAQUE' | 'MASK' | 'BLEND' = 'OPAQUE',
  indices: number[] = [],
): DecodedMesh => ({
  node,
  name,
  skin: -1,
  primitives: [
    {
      positions: Float32Array.from(positions),
      joints: new Uint16Array(0),
      weights: new Float32Array(0),
      indices: Uint32Array.from(indices),
      material: 'cosmo_atlas',
      alphaMode,
      alphaCutoff: 0.5,
    },
  ],
});

interface Options {
  rimRadius?: number;
  lods?: string[];
  hardware?: { fromDeg: number; toDeg: number; r?: number }[];
}

// The rim in the four bands, as unskinned meshes on their own nodes under the head joint's parent.
function packWith(options: Options = {}): DecodedPack {
  const radius = options.rimRadius ?? 0.189;
  const lods = options.lods ?? ['__rim_lod0', '__rim_lodH', '_lod1', '_lod2'];
  const nodes = [node('root', -1), node('j05_head', 0, [0, 0.8, 0])];
  const meshes: DecodedMesh[] = [];
  lods.forEach((lod) => {
    nodes.push(node(`headwear_01_cosmonaut_dome${lod}`, 0));
    meshes.push(
      mesh(
        `headwear_01_cosmonaut_dome${lod}`,
        nodes.length - 1,
        ring(radius, [0.758, 0.766, 0.797, 0.829, 0.837]),
      ),
    );
  });
  (options.hardware ?? []).forEach((h, i) => {
    nodes.push(node(`hardware_${i}_lod0`, 0));
    meshes.push(
      mesh(
        `hardware_${i}_lod0`,
        nodes.length - 1,
        ring(h.r ?? 0.2, [0.78, 0.8], h.fromDeg, h.toDeg, 4),
      ),
    );
  });
  // The head stays at rest: the identity pose.
  const rest = {
    name: 'sleep',
    channels: [
      {
        node: 1,
        path: 'translation' as const,
        interpolation: 'LINEAR' as const,
        times: Float32Array.from([0, 1]),
        values: Float32Array.from([0, 0.8, 0, 0, 0.8, 0]),
        stride: 3,
      },
    ],
  };
  return { nodes, skins: [], meshes, animations: [rest] };
}

describe('readRim', () => {
  it('reads the largest radius of the strip footprint in each of the four bands', () => {
    const readings = readRim(packWith(), spec);
    expect(readings.map((r) => r.lod).sort()).toEqual(['lod0', 'lod1', 'lod2', 'lodH']);
    for (const r of readings) {
      expect(r.maxRadiusM).toBeCloseTo(0.189, 4);
      expect(r.gapM).toBeCloseTo(0, 4);
    }
  });

  it('ignores vertices outside the strip height and outside the copy arc', () => {
    const pack = packWith();
    const extra = mesh('headwear_01_cosmonaut_dome_lod1', 2, [
      0.3 * Math.sin(200 * RAD),
      0.8,
      0.3 * Math.cos(200 * RAD), // in the footprint but not a rim radius: counted
      0.3 * Math.sin(20 * RAD),
      0.8,
      0.3 * Math.cos(20 * RAD), // outside the arc
      0.3 * Math.sin(200 * RAD),
      0.9,
      0.3 * Math.cos(200 * RAD), // above the strip
    ]);
    pack.meshes.push(extra);
    const lod1 = readRim(pack, spec).find((r) => r.lod === 'lod1' && r.maxRadiusM > 0.25);
    expect(lod1?.maxRadiusM).toBeCloseTo(0.3, 4);
    const without = mesh('headwear_01_cosmonaut_dome_lod1', 2, [
      0.3 * Math.sin(20 * RAD),
      0.8,
      0.3 * Math.cos(20 * RAD),
      0.3 * Math.sin(200 * RAD),
      0.9,
      0.3 * Math.cos(200 * RAD),
    ]);
    pack.meshes.pop();
    pack.meshes.push(without);
    expect(readRim(pack, spec).every((r) => r.maxRadiusM < 0.2)).toBe(true);
  });
});

describe('judgeRim', () => {
  it('passes a strip one millimetre above the rim', () => {
    expect(judgeRim(readRim(packWith(), spec), spec)).toEqual([]);
  });

  it('fails a strip that floats 2 mm or more, and one sunk into the rim, naming the band', () => {
    const floating = judgeRim(readRim(packWith({ rimRadius: 0.186 }), spec), spec);
    expect(floating).toHaveLength(4);
    expect(floating[0]).toMatch(/lod0|lodH|lod1|lod2/);
    expect(judgeRim(readRim(packWith({ rimRadius: 0.192 }), spec), spec).length).toBeGreaterThan(0);
    expect(judgeRim(readRim(packWith({ rimRadius: 0.1874 }), spec), spec)).toEqual([]);
    expect(judgeRim(readRim(packWith({ rimRadius: 0.1866 }), spec), spec).length).toBeGreaterThan(
      0,
    );
  });

  it('allows a gap of exactly the tolerance either way and words the two directions', () => {
    const reads = (gapM: number) =>
      (['lod0', 'lodH', 'lod1', 'lod2'] as const).map((lod) => ({
        lod,
        mesh: `rim_${lod}`,
        maxRadiusM: spec.radiusM - STANDOFF_M + gapM,
        gapM,
      }));
    expect(judgeRim(reads(RIM_AGREEMENT_M), spec)).toEqual([]);
    expect(judgeRim(reads(-RIM_AGREEMENT_M), spec)).toEqual([]);
    expect(judgeRim(reads(RIM_AGREEMENT_M + 0.001), spec)[0]).toMatch(/floats above/);
    expect(judgeRim(reads(-RIM_AGREEMENT_M - 0.001), spec)[0]).toMatch(/is sunk into/);
  });

  it('fails a pack that lacks one of the four bands, and one with no rim at all', () => {
    const three = judgeRim(
      readRim(packWith({ lods: ['__rim_lod0', '__rim_lodH', '_lod1'] }), spec),
      spec,
    );
    expect(three.join(' ')).toMatch(/lod2/);
    expect(judgeRim(readRim(packWith({ lods: [] }), spec), spec).length).toBeGreaterThan(0);
  });
});

describe('hardwareClearanceDeg', () => {
  const copyStart = spec.copies[0].centreDeg - 52;
  it('is the angle between the copy and the nearest hardware within the strip height', () => {
    const near = hardwareClearanceDeg(
      packWith({ hardware: [{ fromDeg: 120, toDeg: 130 }] }),
      spec,
      0,
    );
    expect(near).toBeGreaterThan(copyStart - 130 - 2);
    expect(near).toBeLessThan(copyStart - 130 + 2);
    expect(hardwareClearanceDeg(packWith(), spec, 0)).toBe(180);
  });

  it('counts the hardware on either end, and wraps round the face', () => {
    const behind = hardwareClearanceDeg(
      packWith({ hardware: [{ fromDeg: 300, toDeg: 310 }] }),
      spec,
      0,
    );
    expect(behind).toBeGreaterThan(20);
    expect(behind).toBeLessThan(35);
    const inside = hardwareClearanceDeg(
      packWith({ hardware: [{ fromDeg: 190, toDeg: 200 }] }),
      spec,
      0,
    );
    expect(inside).toBe(0);
  });

  it('ignores the rim itself and glass, and anything outside the strip height', () => {
    const glass = packWith({ hardware: [{ fromDeg: 190, toDeg: 200 }] });
    glass.meshes[glass.meshes.length - 1].primitives[0].alphaMode = 'BLEND';
    expect(hardwareClearanceDeg(glass, spec, 0)).toBe(180);
    const high = packWith({ hardware: [{ fromDeg: 190, toDeg: 200 }] });
    high.meshes[high.meshes.length - 1].primitives[0].positions = Float32Array.from(
      ring(0.2, [1.1], 190, 200, 4),
    );
    expect(hardwareClearanceDeg(high, spec, 0)).toBe(180);
  });
});

describe('judgeClearance', () => {
  it('passes 5 degrees and more, fails less', () => {
    expect(CLEARANCE_MIN_DEG).toBe(5);
    expect(judgeClearance(5)).toEqual([]);
    expect(judgeClearance(4.9).join(' ')).toMatch(/5/);
  });
});

describe('the committed pose', () => {
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  it('is sixteen finite numbers of a rigid transform, and is the sleep clip at frame 0', () => {
    expect(BAND_POSE.bindToPosed).toHaveLength(16);
    expect(BAND_POSE.bindToPosed.every(Number.isFinite)).toBe(true);
    const m = BAND_POSE.bindToPosed;
    for (const c of [0, 4, 8]) expect(Math.hypot(m[c], m[c + 1], m[c + 2])).toBeCloseTo(1, 3);
    expect([BAND_POSE.clip, BAND_POSE.seconds, BAND_POSE.joint]).toEqual(['sleep', 0, 'j05_head']);
  });

  it('agrees with the pack within 1 mm and 0.5 degrees, and only then', () => {
    expect(judgePoseFixture(identity, identity)).toEqual([]);
    expect(judgePoseFixture(identity, [...identity.slice(0, 12), 0.0009, 0, 0, 1])).toEqual([]);
    expect(
      judgePoseFixture(identity, [...identity.slice(0, 12), 0.0011, 0, 0, 1]).join(' '),
    ).toMatch(/mm/);
    const turn = (deg: number) => {
      const c = Math.cos(deg * RAD);
      const s = Math.sin(deg * RAD);
      return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    };
    expect(judgePoseFixture(identity, turn(0.4))).toEqual([]);
    expect(judgePoseFixture(identity, turn(0.6)).join(' ')).toMatch(/°|degrees/);
    expect(judgePoseFixture(identity.slice(0, 15), identity).length).toBeGreaterThan(0);
  });
});

describe('headSkinMatrix', () => {
  it('is the head joint of the clip at the time, times the inverse of its rest pose', () => {
    const pack = packWith();
    pack.animations = [
      {
        name: 'sleep',
        channels: [
          {
            node: 1,
            path: 'translation',
            interpolation: 'LINEAR',
            times: Float32Array.from([0]),
            values: Float32Array.from([0.4, 0.25, 0.07]),
            stride: 3,
          },
        ],
      },
    ];
    const m = headSkinMatrix(pack, 'sleep', 0);
    expect(Array.from(m.slice(12, 15))).toEqual([
      expect.closeTo(0.4, 6),
      expect.closeTo(-0.55, 6),
      expect.closeTo(0.07, 6),
    ]);
    expect(Array.from(m.slice(0, 3))).toEqual([1, 0, 0]);
    expect(worldMatrices(pack, null, 0)[1][13]).toBeCloseTo(0.8, 6);
    expect(() => headSkinMatrix(pack, 'nope', 0)).toThrow();
  });
});

describe('copyFacingDeg', () => {
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const centre = spec.copies[0].centreDeg * RAD;
  const normal: [number, number, number] = [Math.sin(centre), 0, Math.cos(centre)];

  it('is the angle between the copy normal and the direction to the camera', () => {
    expect(copyFacingDeg(identity, spec, 0, normal)).toBeCloseTo(0, 3);
    expect(copyFacingDeg(identity, spec, 0, [-normal[0], 0, -normal[2]])).toBeCloseTo(180, 3);
    const tilted: [number, number, number] = [
      normal[0] * Math.cos(10 * RAD),
      Math.sin(10 * RAD),
      normal[2] * Math.cos(10 * RAD),
    ];
    expect(copyFacingDeg(identity, spec, 0, tilted)).toBeCloseTo(10, 3);
  });

  it('follows the pose: a quarter turn about the head axis moves the face-on direction with it', () => {
    const quarter = [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1];
    const turned: [number, number, number] = [normal[2], 0, -normal[0]];
    expect(copyFacingDeg(quarter, spec, 0, turned)).toBeCloseTo(0, 3);
    expect(copyFacingDeg(quarter, spec, 0, normal)).toBeGreaterThan(80);
  });
});

describe('judgeFacing', () => {
  it('passes a copy within 10 degrees in every frame and fails one frame outside', () => {
    expect(judgeFacing([0, 3, 9.9, 7])).toEqual([]);
    expect(judgeFacing([0, 3, 10.5, 7]).join(' ')).toMatch(/10/);
    expect(judgeFacing([]).length).toBeGreaterThan(0);
  });
});

describe('visibleFraction', () => {
  // A copy seen from a camera behind the sleeper; a plate between them hides it.
  const plate = (y0: number, y1: number, across: number): DecodedMesh => {
    const centre = spec.copies[0].centreDeg * RAD;
    const out = [Math.sin(centre), 0, Math.cos(centre)];
    const side = [Math.cos(centre), 0, -Math.sin(centre)];
    const at = (u: number, y: number): number[] => [
      0.25 * out[0] + u * side[0],
      y,
      0.25 * out[2] + u * side[2],
    ];
    const a = at(-across, y0);
    const b = at(across, y0);
    const c = at(across, y1);
    const d = at(-across, y1);
    // Faces the camera direction (outward).
    return mesh('plate_lod0', 0, [...a, ...b, ...c, ...d], 'OPAQUE', [0, 1, 2, 0, 2, 3]);
  };

  it('is about 1 with nothing in front, and falls when an opaque plate covers the copy', () => {
    const free = visibleFraction(packWith(), spec, 0, 'sleep', 0);
    expect(free).toBeGreaterThan(0.95);
    const covered = packWith();
    covered.meshes.push(plate(0.7, 0.95, 0.3));
    expect(visibleFraction(covered, spec, 0, 'sleep', 0)).toBeLessThan(0.1);
    const half = packWith();
    half.meshes.push(plate(0.7, 0.797, 0.3));
    const fraction = visibleFraction(half, spec, 0, 'sleep', 0);
    expect(fraction).toBeGreaterThan(0.3);
    expect(fraction).toBeLessThan(0.7);
  });

  it('is measured with glass and cutouts not hiding the copy', () => {
    const glass = packWith();
    const p = plate(0.7, 0.9, 0.3);
    p.primitives[0].alphaMode = 'BLEND';
    glass.meshes.push(p);
    expect(visibleFraction(glass, spec, 0, 'sleep', 0)).toBeGreaterThan(0.95);
  });
});

describe('judgeVisible', () => {
  it('fails a fraction under the limit and names what was measured', () => {
    expect(judgeVisible(0.9, 'copy 0')).toEqual([]);
    expect(judgeVisible(VISIBLE_MIN + 0.001, 'copy 0')).toEqual([]);
    expect(judgeVisible(VISIBLE_MIN, 'copy 0')).toHaveLength(1);
    expect(judgeVisible(0.5, 'copy 0').join(' ')).toMatch(/copy 0/);
  });
});

describe('checkBandGates', () => {
  it('fails closed with no decoded pack', () => {
    expect(checkBandGates(undefined)).toEqual(['the band gates need the decoded pack']);
  });

  it('runs every check: a pack that differs from the committed pose and floats has both findings', () => {
    const findings = checkBandGates(packWith({ rimRadius: 0.186 })).join('\n');
    expect(findings).toMatch(/pose/);
    expect(findings).toMatch(/lod0/);
  });

  it('judges the rim of a pack whose head joint is missing as a finding, not a crash', () => {
    const pack = packWith();
    pack.nodes[1].name = 'j99_other';
    expect(checkBandGates(pack).join('\n')).toMatch(/j05_head/);
  });

  it('fails a pack whose head has no spec for its headwear: no rim at all', () => {
    expect(checkBandGates(packWith({ lods: [] })).join('\n')).toMatch(/rim/);
  });
});
