import type { DecodedPack } from './decodedPack';
import { evaluatePose } from './poseEvaluator';
import { clipFrames } from './gates/poseMeasure';

/** What assets/blender/characters/pose_oracle.py writes: Blender's depsgraph vertices (Y up, metres). */
export interface PoseOracle {
  frames: Record<string, number[]>;
  objects: Record<
    string,
    {
      rest: number[];
      weights?: Record<string, number>[];
      clips: Record<string, Record<string, number[]>>;
    }
  >;
}

export interface OracleStats {
  max: number;
  p99: number;
}

export interface OracleReport {
  vertices: number;
  /** Worst distance, in mm, between a pack vertex and the oracle rest vertex it was matched to. */
  matchWorstMm: number;
  /** Pack vertices whose best coincident oracle vertex still has clearly different weights. */
  unmatchedByLabel: number;
  /** Pack vertices with more than one oracle vertex within 0.1 mm, decided by the weight tie-break. */
  tieBroken: number;
  /** Largest Blender weight mass on joints the pack vertex does not use, and how many vertices lose more than 0.002. */
  omittedMax: number;
  omittedCount: number;
  /** Where the largest error is, for diagnosis. */
  worstVertex: string;
  perClip: Record<string, OracleStats>;
  /** Worst error in mm per oracle mesh, to say where a mismatch lives. */
  perMesh: Record<string, number>;
  overall: OracleStats;
  /** The same comparison against an oracle taken with no action assigned: it has to fail. */
  bindPose: OracleStats;
  findings: string[];
}

export const ORACLE_TOLERANCE_MM = 0.5;
/** Far above the quantisation step of the pack and far below the distance between two distinct vertices. */
export const ORACLE_MATCH_MM = 0.3;

const percentile = (sorted: number[], q: number): number =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];

const stats = (values: number[]): OracleStats => {
  const sorted = [...values].sort((a, b) => a - b);
  return { max: sorted.length ? sorted[sorted.length - 1] : 0, p99: percentile(sorted, 0.99) };
};

const CELL = 0.001;

type Weights = Record<string, number>;

function packWeights(joints: Uint16Array, weights: Float32Array, names: string[]): Weights[] {
  const out: Weights[] = [];
  for (let v = 0; v < joints.length / 4; v++) {
    const w: Weights = {};
    for (let k = 0; k < 4; k++) {
      const name = names[joints[v * 4 + k]] ?? '';
      if (weights[v * 4 + k] > 0) w[name] = (w[name] ?? 0) + weights[v * 4 + k];
    }
    out.push(w);
  }
  return out;
}

const weightGap = (a: Weights, b: Weights): number => {
  let gap = 0;
  for (const name of new Set([...Object.keys(a), ...Object.keys(b)]))
    gap += Math.abs((a[name] ?? 0) - (b[name] ?? 0));
  return gap;
};

/** Above this L1 gap between the pack's and Blender's weights (the pack keeps four influences, quantised) a match is not trusted. */
const WEIGHT_GAP = 0.1;

/**
 * The index of the oracle vertex nearest each pack vertex, found through a 1 mm grid. Vertices within 0.1 mm of
 * the nearest count as coincident and the one whose weights are closest to the pack's wins, so the match never
 * depends on the evaluator.
 */
function matchVertices(
  rest: number[],
  positions: Float32Array,
  oracleWeights?: Weights[],
  pack?: Weights[],
): {
  index: number[];
  distanceMm: number[];
  unlabelled: number;
  tieBroken: number;
  omittedMax: number;
  omittedCount: number;
} {
  const grid = new Map<string, number[]>();
  const key = (x: number, y: number, z: number) =>
    `${Math.floor(x / CELL)},${Math.floor(y / CELL)},${Math.floor(z / CELL)}`;
  for (let v = 0; v < rest.length / 3; v++) {
    const k = key(rest[v * 3], rest[v * 3 + 1], rest[v * 3 + 2]);
    const cell = grid.get(k);
    if (cell) cell.push(v);
    else grid.set(k, [v]);
  }
  const index: number[] = [];
  const distanceMm: number[] = [];
  let unlabelled = 0;
  let tieBroken = 0;
  let omittedMax = 0;
  let omittedCount = 0;
  for (let v = 0; v < positions.length / 3; v++) {
    const [x, y, z] = [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
    const [cx, cy, cz] = [Math.floor(x / CELL), Math.floor(y / CELL), Math.floor(z / CELL)];
    const near: { o: number; d: number }[] = [];
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++)
          for (const o of grid.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) {
            near.push({
              o,
              d: Math.hypot(x - rest[o * 3], y - rest[o * 3 + 1], z - rest[o * 3 + 2]),
            });
          }
    const anyD = Math.min(Infinity, ...near.map((n) => n.d));
    const coincident = near.filter((n) => n.d <= anyD + 1e-4);
    if (coincident.length > 1) tieBroken++;
    let pick = coincident[0];
    if (oracleWeights && pack && coincident.length > 0) {
      let bestGap = Infinity;
      for (const c of coincident) {
        const gap = weightGap(oracleWeights[c.o], pack[v]);
        if (gap < bestGap) [pick, bestGap] = [c, gap];
      }
      if (bestGap > WEIGHT_GAP) unlabelled++;
      let omitted = 0;
      for (const [name, w] of Object.entries(oracleWeights[pick.o]))
        if (!(name in pack[v])) omitted += w;
      omittedMax = Math.max(omittedMax, omitted);
      if (omitted > 0.002) omittedCount++;
    }
    index.push(pick ? pick.o : -1);
    distanceMm.push(pick ? pick.d * 1000 : Infinity);
  }
  return { index, distanceMm, unlabelled, tieBroken, omittedMax, omittedCount };
}

export interface CompareOptions {
  tolerance?: number;
  /**
   * 'pack' evaluates the pack's own weights (E2b); 'blender' a copy with Blender's float weights on the same four
   * joints, renormalised (E2a as first ruled); 'blenderFull' every Blender weight, the joints the pack dropped included
   * (the evaluator is linear in the weights, so the kept and the dropped joints are posed separately and added).
   */
  weights?: 'pack' | 'blender' | 'blenderFull';
  /** Re-quantise the pack's weights to this many bits and renormalise (a bad control for E2b). */
  requantBits?: number;
  /** Evaluate this many frames late (a liar for E2a). */
  timeShiftFrames?: number;
}

/** The pack twice: its own four joints with Blender's weights, and the joints Blender weights but the pack dropped. */
function blenderFullPacks(
  pack: DecodedPack,
  bound: { name: string; primitive: number; index: number[] }[],
  oracle: PoseOracle,
): [DecodedPack, DecodedPack] {
  const copy = () =>
    pack.meshes.map((mesh) => ({
      ...mesh,
      primitives: mesh.primitives.map((primitive) => ({
        ...primitive,
        joints: Uint16Array.from(primitive.joints),
        weights: Float32Array.from(primitive.weights),
      })),
    }));
  const kept = copy();
  const dropped = copy();
  const at = new Map(kept.map((mesh, i) => [mesh.name, i]));
  for (const { name, primitive, index } of bound) {
    const mesh = at.get(name)!;
    const skin = pack.skins[pack.meshes[mesh].skin];
    const slot = new Map(skin.joints.map((n, i) => [pack.nodes[n].name, i]));
    const blender = oracle.objects[name].weights!;
    const a = kept[mesh].primitives[primitive];
    const b = dropped[mesh].primitives[primitive];
    const names = skin.joints.map((n) => pack.nodes[n].name);
    for (let v = 0; v < index.length; v++) {
      const used = new Set<string>();
      for (let k = 0; k < 4; k++) {
        const joint = names[a.joints[v * 4 + k]];
        if (a.weights[v * 4 + k] > 0) used.add(joint);
        a.weights[v * 4 + k] = a.weights[v * 4 + k] > 0 ? (blender[index[v]][joint] ?? 0) : 0;
      }
      const extra = Object.entries(blender[index[v]]).filter(([joint]) => !used.has(joint));
      for (let k = 0; k < 4; k++) {
        const [joint, w] = extra[k] ?? ['', 0];
        b.joints[v * 4 + k] = slot.get(joint) ?? 0;
        b.weights[v * 4 + k] = w;
      }
    }
  }
  return [
    { ...pack, meshes: kept },
    { ...pack, meshes: dropped },
  ];
}

/** A copy of the pack whose weights are replaced per matched vertex; the evaluator itself is not touched. */
function withWeights(
  pack: DecodedPack,
  bound: { name: string; primitive: number; index: number[] }[],
  oracle: PoseOracle,
  options: CompareOptions,
): DecodedPack {
  const meshes = pack.meshes.map((mesh) => ({
    ...mesh,
    primitives: mesh.primitives.map((primitive) => ({
      ...primitive,
      weights: Float32Array.from(primitive.weights),
    })),
  }));
  const at = new Map(meshes.map((mesh, i) => [mesh.name, i]));
  for (const { name, primitive, index } of bound) {
    const mesh = meshes[at.get(name)!];
    const { joints, weights } = mesh.primitives[primitive];
    const names = pack.skins[mesh.skin].joints.map((n) => pack.nodes[n].name);
    const blender = oracle.objects[name].weights;
    for (let v = 0; v < index.length; v++) {
      const next = [0, 0, 0, 0];
      for (let k = 0; k < 4; k++) {
        const own = weights[v * 4 + k];
        if (options.weights === 'blender' && blender)
          next[k] = blender[index[v]][names[joints[v * 4 + k]]] ?? 0;
        else if (options.requantBits)
          next[k] =
            Math.round(own * (2 ** options.requantBits - 1)) / (2 ** options.requantBits - 1);
        else next[k] = own;
      }
      const sum = next.reduce((a, b) => a + b, 0);
      if (sum > 0) for (let k = 0; k < 4; k++) weights[v * 4 + k] = next[k] / sum;
    }
  }
  return { ...pack, meshes };
}

/**
 * Compares the evaluator on the decoded pack with Blender's own depsgraph. Pack vertices are matched to
 * the oracle's by rest position inside the mesh of the same name (the exporter splits and reorders
 * vertices); the matched oracle vertex is never used to pose anything, only to say where to look.
 */
export function compareToOracle(
  pack: DecodedPack,
  oracle: PoseOracle,
  options: CompareOptions = {},
): OracleReport {
  const tolerance = options.tolerance ?? ORACLE_TOLERANCE_MM;
  const findings: string[] = [];
  // A packed pack stores quantised positions with the scale in the inverse bind matrices, so the rest position of a vertex is the bind pose the evaluator computes (joint rest transforms times inverse bind); a wrong bind pose shows up as vertices that match nothing.
  const restPose = evaluatePose(pack, null, 0);
  const meshes = new Map(pack.meshes.map((mesh, i) => [mesh.name, i]));
  const bound: { name: string; primitive: number; index: number[] }[] = [];
  let matchWorst = 0;
  let vertices = 0;
  let unmatchedByLabel = 0;
  let tieBroken = 0;
  let omittedMax = 0;
  let omittedCount = 0;
  for (const [name, object] of Object.entries(oracle.objects)) {
    const at = meshes.get(name);
    if (at === undefined) {
      findings.push(`E2: the oracle mesh ${name} is not in the pack`);
      continue;
    }
    pack.meshes[at].primitives.forEach((primitive, p) => {
      const skin = pack.skins[pack.meshes[at].skin];
      const packLabels = skin
        ? packWeights(
            primitive.joints,
            primitive.weights,
            skin.joints.map((n) => pack.nodes[n].name),
          )
        : undefined;
      const {
        index,
        distanceMm,
        unlabelled,
        tieBroken: ties,
        omittedMax: om,
        omittedCount: oc,
      } = matchVertices(object.rest, restPose[at].positions[p], object.weights, packLabels);
      unmatchedByLabel += unlabelled;
      tieBroken += ties;
      omittedMax = Math.max(omittedMax, om);
      omittedCount += oc;
      const worst = Math.max(0, ...distanceMm);
      matchWorst = Math.max(matchWorst, worst);
      vertices += index.length;
      if (!(worst <= ORACLE_MATCH_MM)) {
        findings.push(
          `E2: ${name} primitive ${p} has a vertex ${worst.toFixed(3)} mm from any oracle vertex (at most ${ORACLE_MATCH_MM})`,
        );
      }
      bound.push({ name, primitive: p, index });
    });
  }
  for (const mesh of pack.meshes) {
    if (mesh.name.endsWith('_lod0') && !(mesh.name in oracle.objects)) {
      findings.push(`E2: the pack mesh ${mesh.name} has no oracle`);
    }
  }

  const evalPack =
    options.weights === 'blender' || options.requantBits
      ? withWeights(pack, bound, oracle, options)
      : pack;
  const [keptPack, droppedPack] =
    options.weights === 'blenderFull' ? blenderFullPacks(pack, bound, oracle) : [evalPack, null];
  const perClip: Record<string, OracleStats> = {};
  const perMesh: Record<string, number> = {};
  let worstVertex = { mm: 0, where: '' };
  const all: number[] = [];
  const bind: number[] = [];
  for (const [clip, frames] of Object.entries(oracle.frames)) {
    const errors: number[] = [];
    for (const frame of frames) {
      const at30 = (frame + (options.timeShiftFrames ?? 0)) / 30;
      const posed = evaluatePose(keptPack, clip, at30);
      const extra = droppedPack ? evaluatePose(droppedPack, clip, at30) : null;
      for (const { name, primitive, index } of bound) {
        const mesh = posed[meshes.get(name)!];
        const positions = Float32Array.from(mesh.positions[primitive]);
        if (extra) {
          const more = extra[meshes.get(name)!].positions[primitive];
          for (let i = 0; i < positions.length; i++) positions[i] += more[i];
        }
        const expected = oracle.objects[name].clips[clip][String(frame)];
        const rest = oracle.objects[name].rest;
        for (let v = 0; v < index.length; v++) {
          const o = index[v] * 3;
          const at = v * 3;
          const e =
            1000 *
            Math.hypot(
              positions[at] - expected[o],
              positions[at + 1] - expected[o + 1],
              positions[at + 2] - expected[o + 2],
            );
          errors.push(e);
          perMesh[name] = Math.max(perMesh[name] ?? 0, e);
          if (e > worstVertex.mm) {
            worstVertex = {
              mm: e,
              where: `${name} p${primitive} v${v} (oracle ${index[v]}) ${clip} f${frame} pack weights ${Array.from(pack.meshes[meshes.get(name)!].primitives[primitive].weights.slice(v * 4, v * 4 + 4)).map((w) => w.toFixed(3))} joints ${Array.from(pack.meshes[meshes.get(name)!].primitives[primitive].joints.slice(v * 4, v * 4 + 4))} oracle weights ${JSON.stringify(oracle.objects[name].weights?.[index[v]])}`,
            };
          }
          bind.push(
            1000 *
              Math.hypot(
                positions[at] - rest[o],
                positions[at + 1] - rest[o + 1],
                positions[at + 2] - rest[o + 2],
              ),
          );
        }
      }
    }
    perClip[clip] = stats(errors);
    all.push(...errors);
  }
  const overall = stats(all);
  const bindPose = stats(bind);
  if (!(overall.max <= tolerance)) {
    findings.push(
      `E2: the evaluator differs from Blender by ${overall.max.toFixed(3)} mm (at most ${tolerance})`,
    );
  }
  if (!(bindPose.p99 > 2 * tolerance)) {
    findings.push(
      `E2: an oracle taken with no action assigned is ${bindPose.p99.toFixed(3)} mm (p99) from the evaluator, it cannot tell a pose from none`,
    );
  }
  return {
    vertices,
    matchWorstMm: matchWorst,
    unmatchedByLabel,
    tieBroken,
    omittedMax,
    omittedCount,
    worstVertex: worstVertex.where,
    perClip,
    perMesh,
    overall,
    bindPose,
    findings,
  };
}

/**
 * E2b ceilings (GA14): the geometric means, to two significant digits, of the shipped verdict (max 1.198 mm, worst
 * per-clip p99 0.568 mm) and the same pack with its weights re-quantised to 6 bits (max 3.235 mm, worst per-clip p99 1.557 mm).
 */
export const E2B_MAX_MM = 2.0;
export const E2B_P99_MM = 0.94;

/** Judges a pack-weights report against the E2b ceilings. */
export function judgeE2b(report: OracleReport): string[] {
  const findings: string[] = [];
  if (!(report.overall.max <= E2B_MAX_MM)) {
    findings.push(
      `E2b: the pack's skinning is ${report.overall.max.toFixed(3)} mm from Blender (at most ${E2B_MAX_MM})`,
    );
  }
  for (const [clip, s] of Object.entries(report.perClip)) {
    if (!(s.p99 <= E2B_P99_MM)) {
      findings.push(
        `E2b: ${clip} p99 is ${s.p99.toFixed(3)} mm from Blender (at most ${E2B_P99_MM})`,
      );
    }
  }
  return findings;
}

const NO_SEPARATION = 'cannot tell a pose from none';

/** The frames pose_oracle.py dumps per clip (the same four lists as its FRAMES); a drift between the two is loud at assets:verify. */
export const ORACLE_FRAMES: Readonly<Record<string, readonly number[]>> = {
  idle: [0, 30, 68, 90, 119, 120],
  lie_down: [0, 11, 22, 33, 44, 45],
  sleep: [0, 37, 75, 112, 149, 150],
  get_up: [0, 11, 22, 33, 44, 45],
};

/** The oracle must hold exactly the required clips and frames, and end where the pack's clip ends. */
function oracleCoverage(
  pack: DecodedPack,
  oracle: PoseOracle,
  required: Readonly<Record<string, readonly number[]>>,
): string[] {
  const out: string[] = [];
  for (const clip of Object.keys(oracle.frames)) {
    if (!(clip in required)) out.push(`E2: the oracle has an unexpected clip ${clip}`);
  }
  for (const [clip, frames] of Object.entries(required)) {
    const have = oracle.frames[clip];
    if (!have) {
      out.push(`E2: the oracle has no clip ${clip}`);
      continue;
    }
    for (const frame of frames)
      if (!have.includes(frame)) out.push(`E2: clip ${clip} lacks frame ${frame}`);
    for (const frame of have)
      if (!frames.includes(frame)) out.push(`E2: clip ${clip} has an unexpected frame ${frame}`);
    const length = clipFrames(pack, clip);
    if (length !== frames[frames.length - 1]) {
      out.push(
        `E2: clip ${clip} is ${length} frames long, the oracle ends at frame ${frames[frames.length - 1]}`,
      );
    }
  }
  return out;
}

/**
 * The E2 verdict (GA14): E2a, the evaluator against Blender with Blender's own weights on every joint (max and p99 at
 * most ORACLE_TOLERANCE_MM), and E2b, the pack's 8-bit weights against the E2b ceilings.
 */
export function judgeOracle(
  pack: DecodedPack,
  oracle: PoseOracle,
  required: Readonly<Record<string, readonly number[]>> = ORACLE_FRAMES,
): string[] {
  const coverage = oracleCoverage(pack, oracle, required);
  if (coverage.length > 0) return coverage;
  const a = compareToOracle(pack, oracle, { weights: 'blenderFull' });
  const findings = a.findings
    .filter((finding) => !finding.includes(NO_SEPARATION))
    .map((finding) => finding.replace(/^E2:/, 'E2a:'));
  if (!(a.overall.p99 <= ORACLE_TOLERANCE_MM)) {
    findings.push(
      `E2a: the evaluator's p99 is ${a.overall.p99.toFixed(3)} mm from Blender (at most ${ORACLE_TOLERANCE_MM})`,
    );
  }
  findings.push(...judgeE2b(compareToOracle(pack, oracle, { weights: 'pack' })));
  return findings;
}

/** Liars through the same calls: each must be rejected, or the verdict above cannot tell what it claims to. */
export function oracleLiars(pack: DecodedPack, oracle: PoseOracle): string[] {
  const findings: string[] = [];
  const a = compareToOracle(pack, oracle, { weights: 'blenderFull' });
  if (a.findings.some((finding) => finding.includes(NO_SEPARATION))) {
    findings.push(
      'E2a: the bind pose liar is not rejected; the oracle cannot tell a pose from none',
    );
  }
  const late = compareToOracle(pack, oracle, { weights: 'blenderFull', timeShiftFrames: 1 });
  if (!(late.overall.max > ORACLE_TOLERANCE_MM)) {
    findings.push(
      `E2a: an evaluation one frame late is ${late.overall.max.toFixed(3)} mm from Blender, within ${ORACLE_TOLERANCE_MM}; E2a cannot tell a shift in time`,
    );
  }
  const coarse = compareToOracle(pack, oracle, { weights: 'pack', requantBits: 6 });
  if (judgeE2b(coarse).length === 0) {
    findings.push(
      'E2b: weights re-quantised to 6 bits pass the ceilings; E2b cannot separate them',
    );
  }
  return findings;
}
