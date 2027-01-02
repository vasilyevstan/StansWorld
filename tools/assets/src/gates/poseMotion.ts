import type { DecodedPack } from '../decodedPack';
import {
  GATE_JOINTS,
  PoseSampler,
  breathCount,
  clipFrames,
  dominantOn,
  keyFrames,
  percentile,
  surfaceMotion,
} from './poseMeasure';

/** The limits of the pose gates (ruling GT1 and its answers GA4 to GA6), all in mm and degrees. */
export const POSE_LIMITS = {
  /** Gate 4: the lowest vertex of the lying clips rests on the floor within this band. */
  floorLow: -2,
  floorHigh: 3,
  /** Gates 4 and 9: the pelvis stays over its origin. */
  pelvisPlan: 20,
  /** Gate 9: the lying pose. */
  spineFromHorizontal: 20,
  armFraction: 0.8,
  headFromPlusX: 20,
  /** Gate 2: clips that meet, and a clip that starts where any phase of its neighbour can be. */
  seam: 1.0,
  joinIdleToLieDown: 45,
  joinSleepToGetUp: 20,
  /** Gate 3: the torso surface breathes (peak to peak, p95 over the torso vertices). */
  idleBreathLow: 6.3,
  idleBreathHigh: 24,
  sleepBreathLow: 2.7,
  sleepOverIdle: 0.66,
  periodRatio: 1.8,
  torsoVertices: 1118,
} as const;

const TORSO_JOINTS = ['j02_spine1', 'j03_spine2'];
const LYING_CLIPS = ['lie_down', 'sleep', 'get_up'] as const;
const ALL_CLIPS = ['idle', 'lie_down', 'sleep', 'get_up'] as const;

const mm = (value: number): string => `${value.toFixed(2)} mm`;

export interface FloorSample {
  clip: string;
  frame: number;
  visible: number;
  opaque: number;
}
export interface PlanSample {
  clip: string;
  frame: number;
  offset: number;
}
export interface LyingSample {
  frame: number;
  spineDegrees: number;
  armFraction: number;
  headDegrees: number;
}
export interface Join {
  name: string;
  mm: number;
}
export interface BreathMeasure {
  p95: number;
  breaths: number;
  seconds: number;
  vertices: number;
}

export function judgeFloor(floor: readonly FloorSample[]): string[] {
  const out: string[] = [];
  const { floorLow, floorHigh } = POSE_LIMITS;
  for (const s of floor) {
    const where = `${s.clip} frame ${s.frame}`;
    if (!(s.visible >= floorLow && s.visible <= floorHigh)) {
      out.push(
        `gate 4: ${where}: the lowest visible vertex is at ${mm(s.visible)}, outside [${floorLow}, ${floorHigh}] mm`,
      );
    }
    if (!(s.opaque >= floorLow && s.opaque <= floorHigh)) {
      out.push(
        `gate 4: ${where}: the lowest opaque vertex is at ${mm(s.opaque)}, outside [${floorLow}, ${floorHigh}] mm`,
      );
    }
  }
  return out;
}

export function judgePlan(plan: readonly PlanSample[]): string[] {
  return plan
    .filter((s) => !(s.offset <= POSE_LIMITS.pelvisPlan))
    .map(
      (s) =>
        `gate 4: ${s.clip} frame ${s.frame}: the pelvis is ${mm(s.offset)} off its origin in plan, at most ${POSE_LIMITS.pelvisPlan} mm`,
    );
}

export function judgeLying(lying: readonly LyingSample[]): string[] {
  const out: string[] = [];
  for (const s of lying) {
    const where = `gate 9: sleep frame ${s.frame}`;
    if (!(s.spineDegrees <= POSE_LIMITS.spineFromHorizontal)) {
      out.push(
        `${where}: the spine is ${s.spineDegrees.toFixed(1)} deg from horizontal, at most ${POSE_LIMITS.spineFromHorizontal}`,
      );
    }
    if (!(s.armFraction >= POSE_LIMITS.armFraction)) {
      out.push(
        `${where}: the arm fraction is ${s.armFraction.toFixed(2)} (left arm down, right arm up), at least ${POSE_LIMITS.armFraction}`,
      );
    }
    if (!(s.headDegrees <= POSE_LIMITS.headFromPlusX)) {
      out.push(
        `${where}: the head points ${s.headDegrees.toFixed(1)} deg from +X, at most ${POSE_LIMITS.headFromPlusX}`,
      );
    }
  }
  return out;
}

export function judgeSeams(seams: readonly Join[], joins: readonly Join[]): string[] {
  const limits: Record<string, number> = {
    'idle to lie_down frame 0': POSE_LIMITS.joinIdleToLieDown,
    'sleep to get_up frame 0': POSE_LIMITS.joinSleepToGetUp,
  };
  return [
    ...seams
      .filter((s) => !(s.mm <= POSE_LIMITS.seam))
      .map((s) => `gate 2: seam ${s.name} is ${mm(s.mm)} apart, at most ${POSE_LIMITS.seam} mm`),
    ...joins
      .filter((s) => !(s.mm <= (limits[s.name] ?? 0)))
      .map(
        (s) =>
          `gate 2: join ${s.name} is ${mm(s.mm)} apart at its worst phase (lids left out), at most ${limits[s.name] ?? 0} mm`,
      ),
  ];
}

export function judgeBreath(idle: BreathMeasure, sleep: BreathMeasure): string[] {
  const out: string[] = [];
  const L = POSE_LIMITS;
  for (const [name, m] of [
    ['idle', idle],
    ['sleep', sleep],
  ] as const) {
    if (m.vertices !== L.torsoVertices) {
      out.push(`gate 3: ${name}: ${m.vertices} torso vertices, expected ${L.torsoVertices}`);
    }
  }
  if (!(idle.p95 >= L.idleBreathLow && idle.p95 <= L.idleBreathHigh)) {
    out.push(
      `gate 3: idle torso p95 peak-to-peak is ${mm(idle.p95)}, outside [${L.idleBreathLow}, ${L.idleBreathHigh}] mm`,
    );
  }
  if (!(sleep.p95 >= L.sleepBreathLow)) {
    out.push(
      `gate 3: sleep torso p95 peak-to-peak is ${mm(sleep.p95)}, at least ${L.sleepBreathLow} mm`,
    );
  }
  if (!(sleep.p95 / idle.p95 <= L.sleepOverIdle)) {
    out.push(
      `gate 3: sleep breathes ${(sleep.p95 / idle.p95).toFixed(2)} of idle, at most ${L.sleepOverIdle}`,
    );
  }
  if (idle.breaths < 1 || sleep.breaths < 1) {
    out.push(`gate 3: a loop has no breath (idle ${idle.breaths}, sleep ${sleep.breaths})`);
  } else {
    const ratio = sleep.seconds / sleep.breaths / (idle.seconds / idle.breaths);
    if (!(ratio >= L.periodRatio)) {
      out.push(
        `gate 3: the sleep breath period is ${ratio.toFixed(2)} of idle, at least ${L.periodRatio}`,
      );
    }
  }
  return out;
}

export const hasAllClips = (pack: DecodedPack): boolean =>
  ALL_CLIPS.every((c) => pack.animations.some((a) => a.name === c));

export function measureFloor(sampler: PoseSampler): FloorSample[] {
  return LYING_CLIPS.flatMap((clip) =>
    keyFrames(sampler.pack, clip).map((frame) => ({ clip, frame, ...sampler.lowest(clip, frame) })),
  );
}

export function measurePlan(sampler: PoseSampler): PlanSample[] {
  return ALL_CLIPS.flatMap((clip) =>
    keyFrames(sampler.pack, clip).map((frame) => {
      const [x, , z] = sampler.joint(clip, frame, GATE_JOINTS.pelvis);
      return { clip, frame, offset: Math.hypot(x, z) };
    }),
  );
}

export function measureLying(sampler: PoseSampler): LyingSample[] {
  return keyFrames(sampler.pack, 'sleep').map((frame) => {
    const pelvis = sampler.joint('sleep', frame, GATE_JOINTS.pelvis);
    const head = sampler.joint('sleep', frame, GATE_JOINTS.head);
    const left = sampler.joint('sleep', frame, GATE_JOINTS.armLeft);
    const right = sampler.joint('sleep', frame, GATE_JOINTS.armRight);
    const spine = head.map((v, i) => v - pelvis[i]);
    const arm = right.map((v, i) => v - left[i]);
    return {
      frame,
      spineDegrees: (Math.asin(Math.abs(spine[1]) / Math.hypot(...spine)) * 180) / Math.PI,
      armFraction: arm[1] / Math.hypot(...arm),
      headDegrees: (Math.acos(spine[0] / Math.hypot(spine[0], spine[2])) * 180) / Math.PI,
    };
  });
}

export function measureJoins(sampler: PoseSampler): { seams: Join[]; joins: Join[] } {
  const { pack } = sampler;
  const end = (clip: string): [string, number] => [clip, clipFrames(pack, clip)];
  const seam = (name: string, a: [string, number], b: [string, number]) => ({
    name,
    mm: sampler.maxDistance(a, b, false),
  });
  const seams = [
    seam('idle loop', ['idle', 0], end('idle')),
    seam('sleep loop', ['sleep', 0], end('sleep')),
    seam('lie_down end to sleep frame 0', end('lie_down'), ['sleep', 0]),
    seam('get_up end to idle frame 0', end('get_up'), ['idle', 0]),
    seam('lie_down frame 0 to idle frame 0', ['lie_down', 0], ['idle', 0]),
    seam('get_up frame 0 to sleep frame 0', ['get_up', 0], ['sleep', 0]),
  ];
  const worst = (from: string, into: string): number => {
    let most = 0;
    for (let f = 0; f < clipFrames(pack, from); f++) {
      most = Math.max(most, sampler.maxDistance([from, f], [into, 0], true));
    }
    return most;
  };
  return {
    seams,
    joins: [
      { name: 'idle to lie_down frame 0', mm: worst('idle', 'lie_down') },
      { name: 'sleep to get_up frame 0', mm: worst('sleep', 'get_up') },
    ],
  };
}

export function measureBreath(sampler: PoseSampler, clip: string): BreathMeasure {
  const torso = dominantOn(sampler.pack, TORSO_JOINTS);
  const frames = clipFrames(sampler.pack, clip);
  const motion = surfaceMotion(sampler, clip, frames, torso);
  return {
    p95: percentile(motion.peakToPeak, 0.95),
    breaths: breathCount(motion.meanFromStart),
    seconds: frames / 30,
    vertices: torso.length,
  };
}

/** Gates 2, 3, 4 and 9 on the lod0 band, posed by the client's own evaluator. */
export function checkPoseMotion(pack: DecodedPack): string[] {
  const sampler = new PoseSampler(pack);
  const { seams, joins } = measureJoins(sampler);
  return [
    ...judgeFloor(measureFloor(sampler)),
    ...judgePlan(measurePlan(sampler)),
    ...judgeLying(measureLying(sampler)),
    ...judgeSeams(seams, joins),
    ...judgeBreath(measureBreath(sampler, 'idle'), measureBreath(sampler, 'sleep')),
  ];
}
