import {
  type BandSpec,
  SLEEP_BAND_JOINT,
  SLEEP_BAND_SPECS,
  bandGeometry,
  loadCatalog,
} from '@stansworld/characters';
import type { DecodedMesh, DecodedPack } from '../decodedPack';
import { evaluatePose, multiply, type Mat4, worldMatrices } from '../poseEvaluator';
import { type Tri, occludes, rasterise } from './poseEyes';
import { clipSeconds } from './poseMeasure';

// The pose the runtime band is judged in: the head joint's bind-to-posed matrix at frame 0 of the
// `sleep` clip, as numbers (glTF column-major, the pack's axes), read from the pack built at
// d32d791 by `assets:build cosmonaut`. `assets:verify` derives it again from the real pack.
export const BAND_POSE = {
  clip: 'sleep',
  seconds: 0,
  joint: SLEEP_BAND_JOINT,
  bindToPosed: [
    -0.016941, -0.999848, -0.004223, 0, 0.970156, -0.01746, 0.24185, 0, -0.241887, 0, 0.970304, 0, -0.383539,
    0.254954, -0.127402, 1,
  ] as readonly number[],
};

// A strip is on its rim when it is within this of the rim's largest vertex radius plus the 1 mm standoff.
export const RIM_AGREEMENT_M = 0.002;
export const CLEARANCE_MIN_DEG = 5;
export const FACING_MAX_DEG = 10;
export const POSE_TOLERANCE_M = 0.001;
export const POSE_TOLERANCE_DEG = 0.5;
// The pitch of the runtime camera of G6: copy-facing cameras look down this much on a lying sleeper.
export const GATE_PITCH_RAD = 0.35;
// The share of the strip a camera behind the sleeper sees, at least.
export const VISIBLE_MIN = 0.6;
export const STANDOFF_M = 0.001;
// Hardware on the dome's rim lies between these radii about the head axis.
const HARDWARE_RADIUS_M = [0.17, 0.26] as const;
const DEG = 180 / Math.PI;
const BANDS = ['lod0', 'lodH', 'lod1', 'lod2'] as const;

export interface RimReading {
  mesh: string;
  lod: string;
  maxRadiusM: number;
  gapM: number;
}

type Vec = [number, number, number];

const bandOfMesh = (name: string): string | undefined => {
  if (!name.includes('cosmonaut_dome')) return undefined;
  const rim = /__rim_lod(0|H)$/.exec(name);
  if (rim) return `lod${rim[1]}`;
  const dome = /_lod([12])$/.exec(name);
  return dome ? `lod${dome[1]}` : undefined;
};

// The angle of a point about the head axis, from the face (+z) towards head right (+x), in [0, 360).
const angleDeg = (x: number, z: number): number => (((Math.atan2(x, z) * DEG) % 360) + 360) % 360;

const footprints = (spec: BandSpec): { from: number; to: number }[] =>
  spec.copies.map((_, copy) => {
    const { startDeg, endDeg } = bandGeometry(spec, copy);
    return { from: startDeg, to: endDeg };
  });

const within = (angle: number, from: number, to: number): boolean => {
  const a = (((angle - from) % 360) + 360) % 360;
  return a <= to - from;
};

// The largest radius of each rim mesh's vertices inside the strip's footprint, at rest.
export function readRim(pack: DecodedPack, spec: BandSpec): RimReading[] {
  const posed = evaluatePose(pack, null, 0);
  const areas = footprints(spec);
  const readings: RimReading[] = [];
  pack.meshes.forEach((mesh, index) => {
    const lod = bandOfMesh(mesh.name);
    if (!lod) return;
    let max = Number.NEGATIVE_INFINITY;
    mesh.primitives.forEach((primitive, p) => {
      if (!occludes(primitive.alphaMode)) return;
      const positions = posed[index].positions[p];
      for (let v = 0; v < positions.length; v += 3) {
        const y = positions[v + 1];
        if (y < spec.yMinM - 1e-6 || y > spec.yMaxM + 1e-6) continue;
        const a = angleDeg(positions[v], positions[v + 2]);
        if (!areas.some((area) => within(a, area.from, area.to))) continue;
        max = Math.max(max, Math.hypot(positions[v], positions[v + 2]));
      }
    });
    if (max > Number.NEGATIVE_INFINITY) {
      readings.push({ mesh: mesh.name, lod, maxRadiusM: max, gapM: spec.radiusM - STANDOFF_M - max });
    }
  });
  return readings;
}

export function judgeRim(readings: readonly RimReading[], spec: BandSpec): string[] {
  const findings: string[] = [];
  if (readings.length === 0) {
    return ['G6 band: the pack has no rim in the strip footprint'];
  }
  for (const lod of BANDS) {
    if (!readings.some((reading) => reading.lod === lod)) {
      findings.push(`G6 band: the ${lod} band has no rim under the strip`);
    }
  }
  for (const reading of readings) {
    if (Math.abs(reading.gapM) <= RIM_AGREEMENT_M) continue;
    const how = reading.gapM > 0 ? 'floats above' : 'is sunk into';
    findings.push(
      `G6 band: the strip (radius ${(spec.radiusM * 1000).toFixed(1)} mm) ${how} the ${reading.lod} rim ` +
        `(${reading.mesh}, largest radius ${(reading.maxRadiusM * 1000).toFixed(1)} mm) by ` +
        `${(Math.abs(reading.gapM) * 1000).toFixed(1)} mm more than its ${STANDOFF_M * 1000} mm standoff; ` +
        `the limit is ${RIM_AGREEMENT_M * 1000} mm`,
    );
  }
  return findings;
}

const headIndex = (pack: DecodedPack): number => {
  const found = pack.nodes.flatMap((node, i) => (node.name === SLEEP_BAND_JOINT ? [i] : []));
  if (found.length !== 1) {
    throw new Error(`the pack has ${found.length} nodes named ${SLEEP_BAND_JOINT}, expected exactly one`);
  }
  return found[0];
}

// The inverse of a rigid transform (rotation and translation, scale 1).
function rigidInverse(m: ArrayLike<number>): Mat4 {
  const out = new Float64Array(16);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) out[c * 4 + r] = m[r * 4 + c];
  for (let r = 0; r < 3; r++) {
    out[12 + r] = -(out[r] * m[12] + out[4 + r] * m[13] + out[8 + r] * m[14]);
  }
  out[15] = 1;
  return out;
}

const apply = (m: ArrayLike<number>, x: number, y: number, z: number): Vec => [
  m[0] * x + m[4] * y + m[8] * z + m[12],
  m[1] * x + m[5] * y + m[9] * z + m[13],
  m[2] * x + m[6] * y + m[10] * z + m[14],
];

// The head joint of a clip at a time, times the inverse of its rest pose: what the runtime is given.
export function headSkinMatrix(pack: DecodedPack, clip: string, seconds: number): Mat4 {
  const head = headIndex(pack);
  const bind = worldMatrices(pack, null, 0)[head];
  const posed = worldMatrices(pack, clip, seconds)[head];
  return multiply(posed, rigidInverse(bind));
}

// The smallest angle between a copy's ends and any hardware vertex within the strip's height, about
// the head axis, with the pose undone so the head is at rest. 180 when there is none, 0 when one is inside.
export function hardwareClearanceDeg(pack: DecodedPack, spec: BandSpec, copy: number): number {
  const { startDeg, endDeg } = bandGeometry(spec, copy);
  const toHead = rigidInverse(headSkinMatrix(pack, 'sleep', 0));
  const posed = evaluatePose(pack, 'sleep', 0);
  let best = 180;
  pack.meshes.forEach((mesh, index) => {
    if (!mesh.name.endsWith('_lod0') || mesh.name.includes('__rim_')) return;
    mesh.primitives.forEach((primitive, p) => {
      if (!occludes(primitive.alphaMode)) return;
      const positions = posed[index].positions[p];
      for (let v = 0; v < positions.length; v += 3) {
        const [x, y, z] = apply(toHead, positions[v], positions[v + 1], positions[v + 2]);
        if (y < spec.yMinM || y > spec.yMaxM) continue;
        const r = Math.hypot(x, z);
        if (r < HARDWARE_RADIUS_M[0] || r > HARDWARE_RADIUS_M[1]) continue;
        const a = angleDeg(x, z);
        if (within(a, startDeg, endDeg)) {
          best = 0;
          continue;
        }
        const past = (((a - endDeg) % 360) + 360) % 360;
        const before = (((startDeg - a) % 360) + 360) % 360;
        best = Math.min(best, past, before);
      }
    });
  });
  return best;
}

export function judgeClearance(gapDeg: number): string[] {
  if (gapDeg >= CLEARANCE_MIN_DEG) return [];
  return [
    `G6 band: a copy is ${gapDeg.toFixed(1)}° from the nearest hardware, under ${CLEARANCE_MIN_DEG}° ` +
      '(a connector, a lamp or the arm)',
  ];
}

export function judgePoseFixture(committed: readonly number[], derived: ArrayLike<number>): string[] {
  if (committed.length !== 16 || derived.length !== 16) {
    return ['G6 band pose: the committed pose and the pack pose must each be 16 numbers'];
  }
  const findings: string[] = [];
  const moved = Math.hypot(
    committed[12] - derived[12],
    committed[13] - derived[13],
    committed[14] - derived[14],
  );
  if (moved > POSE_TOLERANCE_M) {
    findings.push(
      `G6 band pose: the committed head pose is ${(moved * 1000).toFixed(2)} mm from the pack's, ` +
        `over ${POSE_TOLERANCE_M * 1000} mm`,
    );
  }
  let trace = 0;
  for (let i = 0; i < 3; i++) {
    for (let k = 0; k < 3; k++) trace += committed[i * 4 + k] * derived[i * 4 + k];
  }
  const turned = Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2))) * DEG;
  if (turned > POSE_TOLERANCE_DEG) {
    findings.push(
      `G6 band pose: the committed head pose is turned ${turned.toFixed(2)}° from the pack's, ` +
        `over ${POSE_TOLERANCE_DEG}°`,
    );
  }
  return findings;
}

const unit = (v: Vec): Vec => {
  const n = Math.hypot(...v) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
};

const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

const rotate = (skin: ArrayLike<number>, x: number, y: number, z: number): Vec =>
  apply([...Array.from(skin).slice(0, 12), 0, 0, 0, 1], x, y, z);

// The copy's outward normal in the posed frame: the direction of the camera that faces it.
export function copyNormal(skin: ArrayLike<number>, spec: BandSpec, copy: number): Vec {
  const centre = (spec.copies[copy].centreDeg * Math.PI) / 180;
  return unit(rotate(skin, Math.sin(centre), 0, Math.cos(centre)));
}

// The angle between the copy's outward normal, posed by `skin`, and the direction to the camera.
export function copyFacingDeg(
  skin: ArrayLike<number>,
  spec: BandSpec,
  copy: number,
  toCamera: readonly [number, number, number],
): number {
  const n = copyNormal(skin, spec, copy);
  const c = unit([toCamera[0], toCamera[1], toCamera[2]]);
  return Math.acos(Math.max(-1, Math.min(1, n[0] * c[0] + n[1] * c[1] + n[2] * c[2]))) * DEG;
}

export function judgeFacing(anglesDeg: readonly number[]): string[] {
  if (anglesDeg.length === 0) return ['G6 band: no facing was measured'];
  const worst = Math.max(...anglesDeg);
  if (worst <= FACING_MAX_DEG) return [];
  return [
    `G6 band: the copy turns ${worst.toFixed(1)}° away from the camera that faces it at frame 0 in one ` +
      `of the sleep frames, over ${FACING_MAX_DEG}°`,
  ];
}

const TAG_STRIP = 1;
const TAG_OCCLUDER = 2;

// The share of the copy's strip that a camera looking along `toward` (default: facing the copy)
// sees, after the opaque geometry of the pose.
export function visibleFraction(
  pack: DecodedPack,
  spec: BandSpec,
  copy: number,
  clip: string,
  seconds: number,
  toward?: readonly [number, number, number],
): number {
  const skin = headSkinMatrix(pack, clip, seconds);
  const band = bandGeometry(spec, copy);
  const vertex = (i: number): Vec =>
    apply(skin, band.positions[i * 3], band.positions[i * 3 + 1], band.positions[i * 3 + 2]);
  const strip: Tri[] = [];
  for (let t = 0; t < band.indices.length; t += 3) {
    strip.push({
      a: vertex(band.indices[t]),
      b: vertex(band.indices[t + 1]),
      c: vertex(band.indices[t + 2]),
      tag: TAG_STRIP,
    });
  }
  const occluders: Tri[] = [];
  const posed = evaluatePose(pack, clip, seconds);
  pack.meshes.forEach((mesh: DecodedMesh, index) => {
    if (!mesh.name.endsWith('_lod0') || mesh.name.includes('__rim_')) return;
    mesh.primitives.forEach((primitive, p) => {
      if (!occludes(primitive.alphaMode)) return;
      const positions = posed[index].positions[p];
      const at = (i: number): Vec => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
      for (let t = 0; t + 2 < primitive.indices.length; t += 3) {
        occluders.push({
          a: at(primitive.indices[t]),
          b: at(primitive.indices[t + 1]),
          c: at(primitive.indices[t + 2]),
          tag: TAG_OCCLUDER,
        });
      }
    });
  });

  const dir = toward ? unit([toward[0], toward[1], toward[2]]) : copyNormal(skin, spec, copy);
  const right = unit(cross([0, 1, 0], dir));
  const up = cross(dir, right);
  const mid = (spec.yMinM + spec.yMaxM) / 2;
  const centreAngle = (spec.copies[copy].centreDeg * Math.PI) / 180;
  const centre = apply(skin, spec.radiusM * Math.sin(centreAngle), mid, spec.radiusM * Math.cos(centreAngle));
  const camera = { centre, right, up, dir };
  const count = (tris: readonly Tri[]): number => {
    const { tag } = rasterise(tris, camera, 400, 2);
    let n = 0;
    for (const value of tag) if (value === TAG_STRIP) n++;
    return n;
  };
  const whole = count(strip);
  if (whole === 0) return 0;
  return count([...occluders, ...strip]) / whole;
}

export function judgeVisible(fraction: number, what: string): string[] {
  if (fraction > VISIBLE_MIN) return [];
  return [
    `G6 band: ${what}: ${(fraction * 100).toFixed(0)} % of the strip is visible from behind the sleeper, ` +
      `at most ${(VISIBLE_MIN * 100).toFixed(0)} % allowed`,
  ];
}

function attempt(what: string, check: () => string[]): string[] {
  try {
    return check();
  } catch (error) {
    return [`G6 band: ${what} could not be judged: ${error instanceof Error ? error.message : String(error)}`];
  }
}

// Headwear the pack wears that declares a band must have a spec.
function missingSpecs(pack: DecodedPack): string[] {
  const headwear = loadCatalog().items.headwear;
  const worn = new Set<number>();
  for (const mesh of pack.meshes) {
    const match = /^headwear_(\d+)_/.exec(mesh.name);
    if (match) worn.add(Number(match[1]));
  }
  return [...worn]
    .filter((id) => headwear[id]?.sleepBand && !SLEEP_BAND_SPECS[id])
    .map((id) => `G6 band: headwear ${id} declares a sleep band and has no band spec`);
}

// The band gates of a decoded pack (G6, the parts that need no browser).
export function checkBandGates(pack: DecodedPack | undefined): string[] {
  if (!pack) return ['the band gates need the decoded pack'];
  const spec = SLEEP_BAND_SPECS[1];
  const findings = [...attempt('the headwear specs', () => missingSpecs(pack))];
  findings.push(
    ...attempt('the pose', () =>
      judgePoseFixture(BAND_POSE.bindToPosed, headSkinMatrix(pack, BAND_POSE.clip, BAND_POSE.seconds)),
    ),
  );
  findings.push(...attempt('the rim', () => judgeRim(readRim(pack, spec), spec)));
  spec.copies.forEach((_, copy) => {
    findings.push(
      ...attempt(`copy ${copy} clearance`, () => judgeClearance(hardwareClearanceDeg(pack, spec, copy))),
    );
    findings.push(
      ...attempt(`copy ${copy} facing`, () => {
        const length = clipSeconds(pack, BAND_POSE.clip);
        const toCamera = copyNormal(headSkinMatrix(pack, BAND_POSE.clip, BAND_POSE.seconds), spec, copy);
        const times = [0, 0.25, 0.5, 0.75].map((share) => length * share);
        return judgeFacing(
          times.map((t) => copyFacingDeg(headSkinMatrix(pack, BAND_POSE.clip, t), spec, copy, toCamera)),
        );
      }),
    );
    findings.push(
      ...attempt(`copy ${copy} visibility`, () =>
        judgeVisible(visibleFraction(pack, spec, copy, BAND_POSE.clip, BAND_POSE.seconds), `copy ${copy}`),
      ),
    );
    // The control, through the same call: a copy on the face side, seen by the camera that faces this one.
    findings.push(
      ...attempt(`copy ${copy} visibility control`, () => {
        const skin = headSkinMatrix(pack, BAND_POSE.clip, BAND_POSE.seconds);
        const face = { ...spec, copies: [{ centreDeg: 0 }] };
        const fraction = visibleFraction(
          pack,
          face,
          0,
          BAND_POSE.clip,
          BAND_POSE.seconds,
          copyNormal(skin, spec, copy),
        );
        return judgeVisible(fraction, 'the face-side control').length > 0
          ? []
          : [`G6 band: the visibility control (a copy on the face side) was ${fraction.toFixed(2)} visible and did not fail`];
      }),
    );
  });
  return findings;
}
