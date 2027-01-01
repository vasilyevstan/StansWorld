// Pure helpers of the browser tests (no Playwright import, so a unit test can load them).

// The own heading is a whole wire byte, but a remote's is drawn (blended, shortest arc) and is
// fractional while it settles; the test waits until it is within half a step of the mover's, so a
// remote that is one whole step off never passes.
export const HEADING_TOLERANCE_STEPS = 0.5;

// The shortest distance between two wire headings, in steps: a full turn is 256.
export function headingGapSteps(a: number, b: number): number {
  const d = (((a - b) % 256) + 256) % 256;
  return Math.min(d, 256 - d);
}

export interface Walk {
  key: string;
  dx: number;
  dz: number;
  heading: number;
}

// The four keys at yaw 0: W is +z, S is -z, D is +x, A is -x, with the heading byte each gives.
export const WALKS: readonly Walk[] = [
  { key: 'KeyD', dx: 1, dz: 0, heading: 64 },
  { key: 'KeyW', dx: 0, dz: 1, heading: 0 },
  { key: 'KeyA', dx: -1, dz: 0, heading: 192 },
  { key: 'KeyS', dx: 0, dz: -1, heading: 128 },
];

// The first direction (not `not`) whose straight path of `lengthM` from the start is walkable by
// the world, sampled every 0.25 m. Chosen from the world, never from a character id: where a
// spawn stands depends on how many characters exist. Throws when there is none.
export function pickWalk(
  start: { x: number; z: number },
  walkable: (x: number, z: number) => boolean,
  not?: Walk,
  lengthM = 3,
): Walk {
  for (const walk of WALKS) {
    if (walk === not) continue;
    let clear = true;
    for (let s = 0.25; s <= lengthM + 1e-9; s += 0.25) {
      if (!walkable(start.x + walk.dx * s, start.z + walk.dz * s)) clear = false;
    }
    if (clear) return walk;
  }
  throw new Error(`no direction is walkable for ${lengthM} m from (${start.x}, ${start.z})`);
}
