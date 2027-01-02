import { daylightHours, sunAt, worldTime, type Season } from './clock';

// The golden table's comparison, shared by the Node test and the Chromium spec so both judge the
// same committed rows. Not exported from the package index, so it never reaches the web bundle.

export interface GoldenRow {
  name: string;
  offsetMs: number;
  worldSeconds: number;
  year: number;
  dayOfYear: number;
  season: Season;
  dayOfSeason: number;
  secondOfDay: number;
  blend: { from: Season; to: Season; t: number };
  declinationDeg: number;
  elevationDeg: number;
  azimuthDeg: number;
  daylightHours: number;
}

export interface GoldenTable {
  epochMs: number;
  rows: GoldenRow[];
}

export const GOLDEN_TIME_TOLERANCE = 1e-6;
export const GOLDEN_ANGLE_TOLERANCE_DEG = 0.001;

function circularDifferenceDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

// Every disagreement between the code and the table, evaluated at `epochMs` (the true epoch of the
// table unless a test tampers with it). Empty means every row agrees.
export function goldenFailures(
  table: GoldenTable,
  epochMs: number,
  angleToleranceDeg = GOLDEN_ANGLE_TOLERANCE_DEG,
): string[] {
  const failures: string[] = [];
  for (const row of table.rows) {
    const nowMs = table.epochMs + row.offsetMs;
    const time = worldTime(nowMs, epochMs);
    const sun = sunAt(time);
    const check = (field: string, ok: boolean, got: unknown, want: unknown) => {
      if (!ok) failures.push(`${row.name}: ${field} ${String(got)} != ${String(want)}`);
    };
    const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;
    check('year', time.year === row.year, time.year, row.year);
    check('dayOfYear', time.dayOfYear === row.dayOfYear, time.dayOfYear, row.dayOfYear);
    check('season', time.season === row.season, time.season, row.season);
    check('dayOfSeason', time.dayOfSeason === row.dayOfSeason, time.dayOfSeason, row.dayOfSeason);
    check(
      'secondOfDay',
      near(time.secondOfDay, row.secondOfDay, GOLDEN_TIME_TOLERANCE),
      time.secondOfDay,
      row.secondOfDay,
    );
    check('blend.from', time.blend.from === row.blend.from, time.blend.from, row.blend.from);
    check('blend.to', time.blend.to === row.blend.to, time.blend.to, row.blend.to);
    check(
      'blend.t',
      near(time.blend.t, row.blend.t, GOLDEN_TIME_TOLERANCE),
      time.blend.t,
      row.blend.t,
    );
    check(
      'declinationDeg',
      near(sun.declinationDeg, row.declinationDeg, angleToleranceDeg),
      sun.declinationDeg,
      row.declinationDeg,
    );
    check(
      'elevationDeg',
      near(sun.elevationDeg, row.elevationDeg, angleToleranceDeg),
      sun.elevationDeg,
      row.elevationDeg,
    );
    check(
      'azimuthDeg',
      circularDifferenceDeg(sun.azimuthDeg, row.azimuthDeg) <= angleToleranceDeg,
      sun.azimuthDeg,
      row.azimuthDeg,
    );
    const daylight = daylightHours(time.dayOfYear);
    check(
      'daylightHours',
      near(daylight, row.daylightHours, GOLDEN_TIME_TOLERANCE),
      daylight,
      row.daylightHours,
    );
  }
  return failures;
}
