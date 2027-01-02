import type { DecodedPack } from './decodedPack';
import { evaluatePose } from './poseEvaluator';

/** What assets/blender/characters/pose_oracle.py writes: Blender's depsgraph vertices (Y up, metres). */
export interface PoseOracle {
  frames: Record<string, number[]>;
  objects: Record<
    string,
    { rest: number[]; weights?: Record<string, number>[]; clips: Record<string, Record<string, number[]>> }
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
  for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) gap += Math.abs((a[name] ?? 0) - (b[name] ?? 0));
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
): { index: number[]; distanceMm: number[]; unlabelled: number } {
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
  for (let v = 0; v < positions.length / 3; v++) {
    const [x, y, z] = [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
    const [cx, cy, cz] = [Math.floor(x / CELL), Math.floor(y / CELL), Math.floor(z / CELL)];
    const near: { o: number; d: number }[] = [];
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++)
          for (const o of grid.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) {
            near.push({ o, d: Math.hypot(x - rest[o * 3], y - rest[o * 3 + 1], z - rest[o * 3 + 2]) });
          }
    const anyD = Math.min(Infinity, ...near.map((n) => n.d));
    const coincident = near.filter((n) => n.d <= anyD + 1e-4);
    let pick = coincident[0];
    if (oracleWeights && pack && coincident.length > 0) {
      let bestGap = Infinity;
      for (const c of coincident) {
        const gap = weightGap(oracleWeights[c.o], pack[v]);
        if (gap < bestGap) [pick, bestGap] = [c, gap];
      }
      if (bestGap > WEIGHT_GAP) unlabelled++;
    }
    index.push(pick ? pick.o : -1);
    distanceMm.push(pick ? pick.d * 1000 : Infinity);
  }
  return { index, distanceMm, unlabelled };
}

/**
 * Compares the evaluator on the decoded pack with Blender's own depsgraph. Pack vertices are matched to
 * the oracle's by rest position inside the mesh of the same name (the exporter splits and reorders
 * vertices); the matched oracle vertex is never used to pose anything, only to say where to look.
 */
export function compareToOracle(
  pack: DecodedPack,
  oracle: PoseOracle,
  tolerance = ORACLE_TOLERANCE_MM,
): OracleReport {
  const findings: string[] = [];
  // A packed pack stores quantised positions with the scale in the inverse bind matrices, so the rest position of a vertex is the bind pose the evaluator computes (joint rest transforms times inverse bind); a wrong bind pose shows up as vertices that match nothing.
  const restPose = evaluatePose(pack, null, 0);
  const meshes = new Map(pack.meshes.map((mesh, i) => [mesh.name, i]));
  const bound: { name: string; primitive: number; index: number[] }[] = [];
  let matchWorst = 0;
  let vertices = 0;
  let unmatchedByLabel = 0;
  for (const [name, object] of Object.entries(oracle.objects)) {
    const at = meshes.get(name);
    if (at === undefined) {
      findings.push(`E2: the oracle mesh ${name} is not in the pack`);
      continue;
    }
    pack.meshes[at].primitives.forEach((primitive, p) => {
      const skin = pack.skins[pack.meshes[at].skin];
      const packLabels = skin
        ? packWeights(primitive.joints, primitive.weights, skin.joints.map((n) => pack.nodes[n].name))
        : undefined;
      const { index, distanceMm, unlabelled } = matchVertices(
        object.rest,
        restPose[at].positions[p],
        object.weights,
        packLabels,
      );
      unmatchedByLabel += unlabelled;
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

  const perClip: Record<string, OracleStats> = {};
  const perMesh: Record<string, number> = {};
  let worstVertex = { mm: 0, where: '' };
  const all: number[] = [];
  const bind: number[] = [];
  for (const [clip, frames] of Object.entries(oracle.frames)) {
    const errors: number[] = [];
    for (const frame of frames) {
      const posed = evaluatePose(pack, clip, frame / 30);
      for (const { name, primitive, index } of bound) {
        const mesh = posed[meshes.get(name)!];
        const positions = mesh.positions[primitive];
        const expected = oracle.objects[name].clips[clip][String(frame)];
        const rest = oracle.objects[name].rest;
        for (let v = 0; v < index.length; v++) {
          const o = index[v] * 3;
          const at = v * 3;
          const e = 1000 * Math.hypot(positions[at] - expected[o], positions[at + 1] - expected[o + 1], positions[at + 2] - expected[o + 2]);
          errors.push(e);
          perMesh[name] = Math.max(perMesh[name] ?? 0, e);
          if (e > worstVertex.mm) {
            worstVertex = { mm: e, where: `${name} p${primitive} v${v} (oracle ${index[v]}) ${clip} f${frame} pack weights ${Array.from(pack.meshes[meshes.get(name)!].primitives[primitive].weights.slice(v * 4, v * 4 + 4)).map((w) => w.toFixed(3))} joints ${Array.from(pack.meshes[meshes.get(name)!].primitives[primitive].joints.slice(v * 4, v * 4 + 4))} oracle weights ${JSON.stringify(oracle.objects[name].weights?.[index[v]])}` };
          }
          bind.push(
            1000 * Math.hypot(positions[at] - rest[o], positions[at + 1] - rest[o + 1], positions[at + 2] - rest[o + 2]),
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
    findings.push(`E2: the evaluator differs from Blender by ${overall.max.toFixed(3)} mm (at most ${tolerance})`);
  }
  if (!(bindPose.p99 > 2 * tolerance)) {
    findings.push(
      `E2: an oracle taken with no action assigned is ${bindPose.p99.toFixed(3)} mm (p99) from the evaluator, it cannot tell a pose from none`,
    );
  }
  return { vertices, matchWorstMm: matchWorst, unmatchedByLabel, worstVertex: worstVertex.where, perClip, perMesh, overall, bindPose, findings };
}
