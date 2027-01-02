import { cellIndex } from '@stansworld/protocol';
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

export interface CrowdMarker {
  cell: number;
  x: number;
  z: number;
  count: number;
}

export interface CrowdPlan {
  drawn: CrowdSleeper[];
  markers: CrowdMarker[];
}

export interface CrowdInput {
  sleepers: readonly CrowdSleeper[];
  // The overflow the server reports per cell (sleepers beyond its cap that were not listed).
  overflow: ReadonlyMap<number, number>;
  x: number;
  z: number;
  excludeId?: number;
  drawCount: number;
  maxMarkers?: number;
}

// Which sleepers are drawn as bodies (the nearest `drawCount`, ties by id) and where the rest are
// shown as "+N sleeping" markers: one per cell holding undrawn sleepers or overflow, at the
// centroid of the undrawn ones (the cell's centre when all that is left is overflow), nearest
// first, at most `maxMarkers`.
export function planCrowd(input: CrowdInput): CrowdPlan {
  const maxMarkers = input.maxMarkers ?? MAX_MARKERS;
  const candidates = input.sleepers
    .filter((s) => s.id !== input.excludeId)
    .map((s) => ({ s, d: Math.hypot(s.mx - input.x, s.mz - input.z) }))
    .sort((a, b) => a.d - b.d || a.s.id - b.s.id);
  const drawn = candidates.slice(0, input.drawCount).map(({ s }) => s);

  const byCell = new Map<number, { n: number; sx: number; sz: number }>();
  for (const { s } of candidates.slice(input.drawCount)) {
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
  return { drawn, markers: markers.slice(0, maxMarkers) };
}
