import { cellIndex } from '@stansworld/protocol';
import type { BodyPose, CharacterFrame, CharacterProfile } from './characters';
import { CHUNK_M, MAX_MARKERS } from './constants';

export interface CrowdSleeper {
  id: number;
  // Wire steps (for the cell) and metres.
  x: number;
  z: number;
  mx: number;
  mz: number;
  heading: number;
  revision: number;
}

export interface CrowdRemote {
  id: number;
  pose: { x: number; z: number; heading: number };
}

export interface CrowdMarker {
  cell: number;
  x: number;
  z: number;
  count: number;
}

export interface CrowdPlan {
  // The awake players that are drawn, and the sleepers that are drawn, each in the order they are
  // wanted; together they are the wanted ids that have something to draw.
  awake: CrowdRemote[];
  drawn: CrowdSleeper[];
  markers: CrowdMarker[];
}

export interface CrowdInput {
  sleepers: readonly CrowdSleeper[];
  // The overflow the server reports per cell (sleepers beyond its cap that were not listed).
  overflow: ReadonlyMap<number, number>;
  // The ids to draw, in the order WorldView.wantedProfiles gives them: the one place that decides
  // who is near enough (awake by their last report, then the nearest sleepers).
  wanted: readonly number[];
  remotes: readonly CrowdRemote[];
  x: number;
  z: number;
  ownId?: number;
  maxMarkers?: number;
}

// What is drawn is exactly the wanted ids, as bodies: a remote wanted is drawn at its interpolated
// pose, a sleeper wanted is drawn lying. Every other sleeper is counted into a "+N sleeping"
// marker, one per cell holding some or overflow, at the centroid of those sleepers (the cell's
// centre when all that is left is overflow), nearest first, at most `maxMarkers`.
export function planCrowd(input: CrowdInput): CrowdPlan {
  const maxMarkers = input.maxMarkers ?? MAX_MARKERS;
  const remoteIds = new Set(input.remotes.map((r) => r.id));
  const remotes = new Map(input.remotes.map((r) => [r.id, r]));
  const sleepers = new Map(input.sleepers.map((s) => [s.id, s]));
  const awake: CrowdRemote[] = [];
  const drawn: CrowdSleeper[] = [];
  const drawnIds = new Set<number>();
  for (const id of input.wanted) {
    if (id === input.ownId) continue;
    const remote = remotes.get(id);
    const sleeper = sleepers.get(id);
    if (remote) awake.push(remote);
    else if (sleeper) drawn.push(sleeper);
    else continue;
    drawnIds.add(id);
  }

  const byCell = new Map<number, { n: number; sx: number; sz: number }>();
  for (const s of input.sleepers) {
    if (s.id === input.ownId || remoteIds.has(s.id) || drawnIds.has(s.id)) continue;
    const cell = cellIndex(s.x, s.z);
    const entry = byCell.get(cell) ?? { n: 0, sx: 0, sz: 0 };
    entry.n++;
    entry.sx += s.mx;
    entry.sz += s.mz;
    byCell.set(cell, entry);
  }
  for (const [cell, extra] of input.overflow) {
    if (extra > 0 && !byCell.has(cell)) byCell.set(cell, { n: 0, sx: 0, sz: 0 });
  }

  const markers: CrowdMarker[] = [];
  for (const [cell, entry] of byCell) {
    const count = entry.n + (input.overflow.get(cell) ?? 0);
    if (count <= 0) continue;
    const x = entry.n > 0 ? entry.sx / entry.n : ((cell & 15) + 0.5) * CHUNK_M;
    const z = entry.n > 0 ? entry.sz / entry.n : ((cell >> 4) + 0.5) * CHUNK_M;
    markers.push({ cell, x, z, count });
  }
  markers.sort(
    (a, b) =>
      Math.hypot(a.x - input.x, a.z - input.z) - Math.hypot(b.x - input.x, b.z - input.z) ||
      a.cell - b.cell,
  );
  return { awake, drawn, markers: markers.slice(0, maxMarkers) };
}

export interface FrameInput {
  own: { x: number; z: number; heading: number; lying: boolean };
  ownId: number | undefined;
  wanted: readonly number[];
  remotes: readonly CrowdRemote[];
  sleepers: readonly CrowdSleeper[];
  overflow: ReadonlyMap<number, number>;
  profile(id: number): CharacterProfile | undefined;
  groundAt(x: number, z: number): number;
}

// The frame the character layer receives: the own body, the awake ones, the lying ones, and the
// lookups the layer needs to dress them.
export function planFrame(input: FrameInput): {
  frame: CharacterFrame;
  bodies: BodyPose[];
  plan: CrowdPlan;
} {
  const plan = planCrowd({
    sleepers: input.sleepers,
    overflow: input.overflow,
    wanted: input.wanted,
    remotes: input.remotes,
    x: input.own.x,
    z: input.own.z,
    ownId: input.ownId,
  });
  const bodies: BodyPose[] = [];
  if (input.ownId !== undefined) bodies.push({ id: input.ownId, ...input.own });
  for (const r of plan.awake) {
    bodies.push({ id: r.id, x: r.pose.x, z: r.pose.z, heading: r.pose.heading, lying: false });
  }
  for (const s of plan.drawn) {
    bodies.push({ id: s.id, x: s.mx, z: s.mz, heading: s.heading, lying: true });
  }
  return {
    frame: { bodies, groundAt: input.groundAt, profile: input.profile },
    bodies,
    plan,
  };
}
