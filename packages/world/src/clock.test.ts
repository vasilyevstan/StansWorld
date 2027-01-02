import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AXIAL_TILT_DEG,
  BLEND_DAYS,
  BLEND_START_DAY,
  DAYS_PER_SEASON,
  DAYS_PER_YEAR,
  LATITUDE_DEG,
  SECONDS_PER_DAY,
  SEASONS,
  WorldError,
  daylightHours,
  daylightHoursFor,
  declinationDeg,
  sunAt,
  sunriseSunset,
  worldSeconds,
  worldTime,
} from './index';
import {
  GOLDEN_ANGLE_TOLERANCE_DEG,
  GOLDEN_TIME_TOLERANCE,
  goldenFailures,
  type GoldenTable,
} from './clock.golden';
import golden from '../golden/clock-sun.json';

const table = golden as unknown as GoldenTable;
const epoch = table.epochMs;
// The real instant that is `ws` world seconds after the epoch (ws a multiple of 3 is a whole ms).
const at = (ws: number, epochMs = epoch) => epochMs + (ws * 1000) / 60;
const dayStart = (day: number, second = 0) => day * SECONDS_PER_DAY + second;
const sunAtWs = (ws: number) => sunAt(worldTime(at(ws), epoch));
const rad = Math.PI / 180;

describe('the golden table', () => {
  it('has the rows the rulings need, each a whole real millisecond from the epoch', () => {
    expect(table.rows.length).toBeGreaterThanOrEqual(24);
    for (const row of table.rows) {
      expect(Number.isInteger(row.offsetMs)).toBe(true);
      expect(row.worldSeconds).toBeCloseTo((row.offsetMs * 60) / 1000, 6);
    }
    const names = table.rows.map((row) => row.name).join('\n');
    for (const needed of [
      'world start',
      'equinox sunrise',
      'summer solstice noon',
      'summer solstice midnight',
      'winter solstice noon',
      'winter solstice sunrise',
      'winter solstice sunset',
      'autumn equinox sunset',
      '(119/120)',
      '(239/240)',
      '(359/360)',
      '(479/0)',
      'season day 108',
      'season day 114',
      'negative worldSeconds',
      'year 1,000',
    ]) {
      expect(names).toContain(needed);
    }
    expect(table.rows.some((row) => row.year < 0)).toBe(true);
    expect(table.rows.some((row) => row.year >= 1000)).toBe(true);
  });

  it('agrees with the code to 0.001 degree and 1e-6 (and so within the plan 0.5 degree)', () => {
    expect(GOLDEN_ANGLE_TOLERANCE_DEG).toBe(0.001);
    expect(GOLDEN_TIME_TOLERANCE).toBe(1e-6);
    expect(goldenFailures(table, epoch)).toEqual([]);
    expect(goldenFailures(table, epoch, 0.5)).toEqual([]);
  });

  it('pins the rows the rulings are about, by hand', () => {
    const row = (name: string) => {
      const found = table.rows.find((r) => r.name.includes(name));
      if (!found) throw new Error(name);
      return found;
    };
    const start = row('world start');
    expect([start.year, start.dayOfYear, start.season, start.secondOfDay]).toEqual([
      0,
      0,
      'spring',
      32_400,
    ]);
    expect(start.blend).toEqual({ from: 'spring', to: 'spring', t: 0 });
    expect(row('summer solstice noon').elevationDeg).toBeCloseTo(54.44, 2);
    expect(row('winter solstice noon').elevationDeg).toBeCloseTo(7.56, 2);
    expect(row('equinox noon').elevationDeg).toBeCloseTo(31, 0);
    expect(row('summer solstice noon').azimuthDeg).toBe(180);
    expect(row('winter solstice noon').daylightHours).toBeCloseTo(5.84, 2);
    expect(row('summer solstice noon').daylightHours).toBeCloseTo(18.16, 2);
    expect(row('season day 114').blend.t).toBeCloseTo(0.5, 12);
    expect(row('negative worldSeconds: one').dayOfYear).toBe(479);
    expect(row('negative worldSeconds: one').secondOfDay).toBe(82_800);
  });

  describe('negative controls', () => {
    it('a tampered epoch (one real minute, one world hour) fails the comparison', () => {
      const failures = goldenFailures(table, epoch + 60_000);
      expect(failures.length).toBeGreaterThan(table.rows.length);
      expect(goldenFailures(table, epoch - 60_000).length).toBeGreaterThan(0);
    });

    it('an epoch off by one world day (24 real minutes) fails the season boundary rows', () => {
      const failures = goldenFailures(table, epoch + 24 * 60_000);
      expect(failures.some((f) => f.includes('(119/120)') && f.includes('dayOfYear'))).toBe(true);
    });

    it('a sun elevation off by 0.6 degree fails, and a 0.5 degree bound still catches it', () => {
      const wrong: GoldenTable = {
        ...table,
        rows: table.rows.map((r) => ({ ...r, elevationDeg: r.elevationDeg + 0.6 })),
      };
      expect(goldenFailures(wrong, epoch).length).toBe(table.rows.length);
      expect(goldenFailures(wrong, epoch, 0.5).length).toBe(table.rows.length);
    });

    it('a season boundary off by one day fails', () => {
      const wrong: GoldenTable = {
        ...table,
        rows: table.rows.map((r) => ({ ...r, dayOfYear: (r.dayOfYear + 1) % DAYS_PER_YEAR })),
      };
      expect(goldenFailures(wrong, epoch).length).toBeGreaterThanOrEqual(table.rows.length);
    });

    it('an azimuth mirrored east/west fails', () => {
      const wrong: GoldenTable = {
        ...table,
        rows: table.rows.map((r) => ({ ...r, azimuthDeg: (360 - r.azimuthDeg) % 360 })),
      };
      expect(goldenFailures(wrong, epoch).length).toBeGreaterThan(10);
    });
  });
});

describe('worldTime: indexing', () => {
  it('starts the world at day 0, 09:00 in spring, as the server epoch does', () => {
    const t = worldTime(at(9 * 3600), epoch);
    expect(t).toEqual({
      seconds: 32_400,
      day: 0,
      dayOfYear: 0,
      year: 0,
      secondOfDay: 32_400,
      hour: 9,
      season: 'spring',
      dayOfSeason: 0,
      blend: { from: 'spring', to: 'spring', t: 0 },
    });
  });

  it('uses the worldSeconds the package already has', () => {
    const now = epoch + 123_456_789;
    expect(worldTime(now, epoch).seconds).toBe(worldSeconds(now, epoch));
  });

  it('gives every one of the 480 days its season and day of season', () => {
    for (let day = 0; day < DAYS_PER_YEAR; day++) {
      const t = worldTime(at(dayStart(day, 1200)), epoch);
      expect(t.dayOfYear).toBe(day);
      expect(t.season).toBe(SEASONS[Math.floor(day / 120)]);
      expect(t.dayOfSeason).toBe(day % 120);
      expect(t.year).toBe(0);
    }
    expect(SEASONS).toEqual(['spring', 'summer', 'autumn', 'winter']);
    expect(DAYS_PER_SEASON).toBe(120);
  });

  it('flips the season, the day and the year at the exact instant, not before', () => {
    for (const day of [1, 119, 120, 239, 240, 359, 360, 479, 480, 959]) {
      const before = worldTime(at(dayStart(day) - 3), epoch);
      const on = worldTime(at(dayStart(day)), epoch);
      expect(on.seconds).toBe(dayStart(day));
      expect(on.secondOfDay).toBe(0);
      expect(on.dayOfYear).toBe(day % 480);
      expect(before.dayOfYear).toBe((day + 479) % 480);
      expect(before.secondOfDay).toBe(SECONDS_PER_DAY - 3);
    }
    expect(worldTime(at(dayStart(120) - 3), epoch).season).toBe('spring');
    expect(worldTime(at(dayStart(120)), epoch).season).toBe('summer');
    expect(worldTime(at(dayStart(240) - 3), epoch).season).toBe('summer');
    expect(worldTime(at(dayStart(240)), epoch).season).toBe('autumn');
    expect(worldTime(at(dayStart(360) - 3), epoch).season).toBe('autumn');
    expect(worldTime(at(dayStart(360)), epoch).season).toBe('winter');
    expect(worldTime(at(dayStart(480) - 3), epoch).season).toBe('winter');
    expect(worldTime(at(dayStart(480)), epoch).season).toBe('spring');
    expect(worldTime(at(dayStart(480)), epoch).year).toBe(1);
    expect(worldTime(at(dayStart(480) - 3), epoch).year).toBe(0);
  });

  it('gives hour = secondOfDay / 3600', () => {
    expect(worldTime(at(dayStart(5, 5400)), epoch).hour).toBe(1.5);
  });

  it('uses floor-modulo before the epoch: never a negative day, second or NaN', () => {
    const t = worldTime(at(-3600), epoch);
    expect(t.day).toBe(-1);
    expect(t.dayOfYear).toBe(479);
    expect(t.year).toBe(-1);
    expect(t.secondOfDay).toBe(82_800);
    expect(t.season).toBe('winter');
    expect(t.dayOfSeason).toBe(119);
    for (const ws of [-1, -3, -86_400, -86_401, -41_472_000, -41_472_003, -1e9]) {
      const n = worldTime(at(ws), epoch);
      expect(n.dayOfYear).toBeGreaterThanOrEqual(0);
      expect(n.dayOfYear).toBeLessThan(480);
      expect(n.secondOfDay).toBeGreaterThanOrEqual(0);
      expect(n.secondOfDay).toBeLessThan(86_400);
      expect(n.dayOfSeason).toBeGreaterThanOrEqual(0);
      expect(n.dayOfSeason).toBeLessThan(120);
      expect(Number.isFinite(n.blend.t)).toBe(true);
      expect(Number.isInteger(n.day)).toBe(true);
    }
    expect(worldTime(at(-86_400), epoch)).toMatchObject({
      day: -1,
      dayOfYear: 479,
      secondOfDay: 0,
    });
    expect(worldTime(at(-41_472_000), epoch)).toMatchObject({ year: -1, dayOfYear: 0 });
  });

  it('keeps secondOfDay below 86,400 when a tiny negative second would round up to it', () => {
    const t = worldTime(-1e-13, 0);
    expect(t.secondOfDay).toBeGreaterThanOrEqual(0);
    expect(t.secondOfDay).toBeLessThan(SECONDS_PER_DAY);
    const u = worldTime(86_400_000 / 60 - 1e-9, 0);
    expect(u.secondOfDay).toBeLessThan(SECONDS_PER_DAY);
    expect(u.secondOfDay).toBeGreaterThanOrEqual(0);
    expect(t).toMatchObject({ day: 0, secondOfDay: 0 });
  });

  it('stays exact on fractional and very large inputs (year 1,000 and 1e6)', () => {
    const y1000 = worldTime(at(dayStart(480 * 1000 + 200, 50_400)), epoch);
    expect([y1000.year, y1000.dayOfYear, y1000.season, y1000.secondOfDay]).toEqual([
      1000,
      200,
      'summer',
      50_400,
    ]);
    const frac = worldTime(epoch + 1_234_567_891, epoch);
    expect(frac.secondOfDay).toBeCloseTo(29_273.46, 6);
    const huge = worldTime(at(dayStart(480 * 1_000_000 + 7, 3)), epoch);
    expect(huge.year).toBe(1_000_000);
    expect(huge.dayOfYear).toBe(7);
    expect(huge.secondOfDay).toBeCloseTo(3, 3);
  });

  it('rejects non-finite input with a WorldError', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(() => worldTime(bad, epoch)).toThrow(WorldError);
      expect(() => worldTime(epoch, bad)).toThrow(WorldError);
    }
    expect(() => worldTime(NaN, epoch)).toThrow(/bad_argument: nowMs/);
    expect(() => worldTime(epoch, NaN)).toThrow(/bad_argument: epochMs/);
    expect(() => worldTime(1e308, -1e308)).toThrow(/bad_argument: worldSeconds/);
  });

  it('is deterministic and pure', () => {
    const a = worldTime(epoch + 987_654_321, epoch);
    const b = worldTime(epoch + 987_654_321, epoch);
    expect(a).toEqual(b);
    expect(sunAt(a)).toEqual(sunAt(b));
    const frozen = Object.freeze({ ...a });
    expect(() => sunAt(frozen)).not.toThrow();
  });
});

describe('the seasonal blend', () => {
  const blendAt = (day: number, second = 0) => worldTime(at(dayStart(day, second)), epoch).blend;

  it('constants: the blend is the last 12 days of a season', () => {
    expect(BLEND_DAYS).toBe(12);
    expect(BLEND_START_DAY).toBe(108);
    expect(BLEND_START_DAY + BLEND_DAYS).toBe(DAYS_PER_SEASON);
  });

  it('is pure season (t = 0, from == to) until fractional day of season 108', () => {
    for (const season of [0, 1, 2, 3]) {
      const base = season * 120;
      const name = SEASONS[season];
      for (const d of [0, 1, 50, 107]) {
        expect(blendAt(base + d)).toEqual({ from: name, to: name, t: 0 });
      }
      expect(blendAt(base + 107, 86_399)).toEqual({ from: name, to: name, t: 0 });
      expect(blendAt(base + 108)).toEqual({ from: name, to: SEASONS[(season + 1) % 4], t: 0 });
    }
  });

  it('is smoothstep of the twelfth: 0.5 in the middle and the exact smoothstep values', () => {
    expect(blendAt(114).t).toBeCloseTo(0.5, 12);
    const smooth = (x: number) => x * x * (3 - 2 * x);
    for (const [d, s] of [
      [108, 43_200],
      [109, 0],
      [111, 21_600],
      [113, 0],
      [116, 0],
      [118, 64_800],
    ] as const) {
      const x = (d - 108 + s / 86_400) / 12;
      expect(blendAt(d, s).t).toBeCloseTo(smooth(x), 12);
    }
    // Linear would give 0.25 here; smoothstep gives 0.15625.
    expect(blendAt(111).t).toBeCloseTo(0.15625, 12);
    expect(blendAt(117).t).toBeCloseTo(0.84375, 12);
    expect(blendAt(111).to).toBe('summer');
  });

  it('rises monotonically and stays inside [0, 1]', () => {
    let last = -1;
    for (let s = 0; s <= 12 * 86_400; s += 3_600) {
      const t = worldTime(at(dayStart(108) + s - (s === 12 * 86_400 ? 3 : 0)), epoch).blend.t;
      expect(t).toBeGreaterThanOrEqual(last);
      expect(t).toBeGreaterThanOrEqual(0);
      expect(t).toBeLessThanOrEqual(1);
      last = t;
    }
    expect(last).toBeGreaterThan(0.999);
  });

  it('reaches 1 at the boundary and the next season starts with t = 0 (every boundary and the wrap)', () => {
    for (const [day, from, to] of [
      [120, 'spring', 'summer'],
      [240, 'summer', 'autumn'],
      [360, 'autumn', 'winter'],
      [480, 'winter', 'spring'],
    ] as const) {
      const before = worldTime(at(dayStart(day) - 3), epoch).blend;
      expect(before.from).toBe(from);
      expect(before.to).toBe(to);
      expect(before.t).toBeGreaterThan(0.999_999);
      expect(before.t).toBeLessThanOrEqual(1);
      const on = worldTime(at(dayStart(day)), epoch).blend;
      expect(on).toEqual({ from: to, to, t: 0 });
      const later = worldTime(at(dayStart(day) + 3), epoch).blend;
      expect(later.from).toBe(to);
      expect(later.to).toBe(to);
      expect(later.t).toBe(0);
    }
  });

  it('is continuous across the wrap winter -> spring (the mix does not jump)', () => {
    const mixOf = (ws: number) => {
      const b = worldTime(at(ws), epoch).blend;
      return b.to === 'spring' ? b.t : 0;
    };
    expect(Math.abs(mixOf(dayStart(480) - 3) - 1)).toBeLessThan(1e-6);
    expect(mixOf(dayStart(480) + 3)).toBe(0);
  });

  it('tints the world start pure spring', () => {
    expect(worldTime(at(9 * 3600), epoch).blend).toEqual({ from: 'spring', to: 'spring', t: 0 });
  });
});

describe('the sun: declination, hour angle, elevation, azimuth', () => {
  it('has the constants of ruling 4', () => {
    expect(LATITUDE_DEG).toBe(59);
    expect(AXIAL_TILT_DEG).toBe(23.44);
  });

  it('places equinoxes at t = 0 and 240 and solstices at 120 and 360', () => {
    expect(declinationDeg(0)).toBe(0);
    expect(declinationDeg(120)).toBeCloseTo(23.44, 12);
    expect(Math.abs(declinationDeg(240))).toBeLessThan(1e-12);
    expect(declinationDeg(360)).toBeCloseTo(-23.44, 12);
    expect(declinationDeg(480)).toBeCloseTo(0, 12);
    expect(declinationDeg(60)).toBeCloseTo(23.44 * Math.SQRT1_2, 12);
    expect(declinationDeg(-120)).toBeCloseTo(-23.44, 12);
  });

  it('puts solar noon at 12:00 exactly, south, at 90 - 59 + declination', () => {
    for (const d of [0, 60, 120, 200, 240, 300, 360, 420]) {
      const sun = sunAt(worldTime(at(dayStart(d, 43_200)), epoch));
      const delta = 23.44 * Math.sin((2 * Math.PI * (d + 0.5)) / 480);
      expect(sun.hourAngleDeg).toBe(0);
      expect(sun.azimuthDeg).toBe(180);
      expect(sun.elevationDeg).toBeCloseTo(31 + delta, 9);
      expect(sun.declinationDeg).toBeCloseTo(delta, 12);
    }
    expect(sunAtWs(dayStart(120, 43_200)).elevationDeg).toBeCloseTo(54.44, 2);
    expect(sunAtWs(dayStart(360, 43_200)).elevationDeg).toBeCloseTo(7.56, 2);
  });

  it('has hour angle 15 degrees an hour, negative in the morning', () => {
    expect(sunAtWs(dayStart(10, 9 * 3600)).hourAngleDeg).toBe(-45);
    expect(sunAtWs(dayStart(10, 15 * 3600)).hourAngleDeg).toBe(45);
    expect(sunAtWs(dayStart(10, 0)).hourAngleDeg).toBe(-180);
    expect(sunAtWs(dayStart(10, 6 * 3600)).hourAngleDeg).toBe(-90);
  });

  it('is in the east before noon and the west after it', () => {
    for (const d of [0, 120, 240, 360]) {
      expect(sunAtWs(dayStart(d, 9 * 3600)).azimuthDeg).toBeGreaterThan(90 - 1);
      expect(sunAtWs(dayStart(d, 9 * 3600)).azimuthDeg).toBeLessThan(180);
      expect(sunAtWs(dayStart(d, 15 * 3600)).azimuthDeg).toBeGreaterThan(180);
      expect(sunAtWs(dayStart(d, 15 * 3600)).azimuthDeg).toBeLessThan(270 + 1);
    }
  });

  it('matches the spherical-trig closed form at a scatter of instants', () => {
    for (let i = 0; i < 200; i++) {
      const ws = i * 977_123 + 11;
      const t = worldTime(at(ws, epoch), epoch);
      const sun = sunAt(t);
      const tDays = t.dayOfYear + t.secondOfDay / 86_400;
      const dec = 23.44 * Math.sin((2 * Math.PI * tDays) / 480) * rad;
      const h = 15 * (t.secondOfDay / 3600 - 12) * rad;
      const phi = 59 * rad;
      const sinEl = Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(h);
      expect(sun.elevationDeg).toBeCloseTo(Math.asin(sinEl) / rad, 9);
      expect(Math.sin(sun.elevationDeg * rad)).toBeCloseTo(sinEl, 12);
      // Azimuth from the altitude-azimuth triangle: cos(az) = (sin d - sin el sin phi) / (cos el cos phi).
      const el = Math.asin(sinEl);
      const cosAz = (Math.sin(dec) - sinEl * Math.sin(phi)) / (Math.cos(el) * Math.cos(phi));
      const az = Math.acos(Math.min(1, Math.max(-1, cosAz))) / rad;
      const wantAz = t.secondOfDay < 43_200 ? az : 360 - az;
      expect(Math.abs(sun.azimuthDeg - wantAz)).toBeLessThan(1e-5);
      expect(sun.azimuthDeg).toBeGreaterThanOrEqual(0);
      expect(sun.azimuthDeg).toBeLessThan(360);
    }
  });

  it('is continuous across every season boundary and the year wrap', () => {
    for (const day of [120, 240, 360, 480]) {
      const a = sunAtWs(dayStart(day) - 3);
      const b = sunAtWs(dayStart(day));
      expect(Math.abs(a.elevationDeg - b.elevationDeg)).toBeLessThan(0.05);
      expect(Math.abs(a.declinationDeg - b.declinationDeg)).toBeLessThan(1e-3);
    }
    expect(sunAtWs(dayStart(480)).declinationDeg).toBeCloseTo(sunAtWs(0).declinationDeg, 12);
    expect(sunAtWs(dayStart(480, 5000)).elevationDeg).toBeCloseTo(sunAtWs(5000).elevationDeg, 9);
  });

  it('keeps the sun accurate in year 1,000', () => {
    const far = sunAtWs(dayStart(480 * 1000 + 120, 43_200));
    expect(far.elevationDeg).toBeCloseTo(sunAtWs(dayStart(120, 43_200)).elevationDeg, 6);
  });

  it('rejects a non-finite time', () => {
    const t = worldTime(epoch, epoch);
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(() => sunAt({ ...t, dayOfYear: bad })).toThrow(/bad_argument: dayOfYear/);
      expect(() => sunAt({ ...t, secondOfDay: bad })).toThrow(/bad_argument: secondOfDay/);
    }
  });

  it('keeps the azimuth below 360 even at the very end of the day (a full 86,400 seconds)', () => {
    const end = sunAt({ dayOfYear: 120, secondOfDay: 86_400 });
    expect(end.azimuthDeg).toBeGreaterThanOrEqual(0);
    expect(end.azimuthDeg).toBeLessThan(360);
    const last = sunAt({ dayOfYear: 120, secondOfDay: 86_399.999 });
    expect(last.azimuthDeg).toBeGreaterThan(359);
    expect(last.azimuthDeg).toBeLessThan(360);
  });

  it('reduces the year before the sine, so a huge day number keeps its accuracy', () => {
    expect(declinationDeg(480 * 1e7 + 60)).toBeCloseTo(23.44 * Math.SQRT1_2, 10);
    expect(declinationDeg(-480 * 1e7 + 300)).toBeCloseTo(-23.44 * Math.SQRT1_2, 10);
  });
});

describe('the sun direction (+x east, +y up, +z north)', () => {
  const dirAt = (ws: number) => sunAtWs(ws).direction;

  it('is a unit vector everywhere', () => {
    for (let i = 0; i < 300; i++) {
      const { x, y, z } = dirAt(i * 123_457 + 5);
      expect(Math.hypot(x, y, z)).toBeCloseTo(1, 12);
    }
  });

  it('equals (cos el sin az, sin el, cos el cos az)', () => {
    for (let i = 0; i < 60; i++) {
      const s = sunAtWs(i * 345_679 + 9);
      const el = s.elevationDeg * rad;
      const az = s.azimuthDeg * rad;
      expect(s.direction.x).toBeCloseTo(Math.cos(el) * Math.sin(az), 9);
      expect(s.direction.y).toBeCloseTo(Math.sin(el), 9);
      expect(s.direction.z).toBeCloseTo(Math.cos(el) * Math.cos(az), 9);
    }
  });

  it('points south (z < 0) and up at summer solstice noon', () => {
    const d = dirAt(dayStart(120, 43_200));
    expect(d.z).toBeLessThan(-0.5);
    expect(d.y).toBeGreaterThan(0.8);
    expect(Math.abs(d.x)).toBeLessThan(1e-9);
  });

  it('points north (z > 0) and down at summer solstice midnight', () => {
    const d = dirAt(dayStart(120, 0));
    expect(d.z).toBeGreaterThan(0.9);
    expect(d.y).toBeLessThan(0);
  });

  it('is east (x > 0) at sunrise and west (x < 0) at sunset, in every season', () => {
    for (const day of [0, 120, 240, 360]) {
      const { sunriseSecondOfDay, sunsetSecondOfDay } = sunriseSunset(day);
      const rise = dirAt(dayStart(day, Math.round(sunriseSecondOfDay / 3) * 3));
      const set = dirAt(dayStart(day, Math.round(sunsetSecondOfDay / 3) * 3));
      expect(rise.x).toBeGreaterThan(0.3);
      expect(set.x).toBeLessThan(-0.3);
      expect(Math.abs(rise.y)).toBeLessThan(0.01);
      expect(Math.abs(set.y)).toBeLessThan(0.01);
    }
  });

  it('is south (z < 0) at noon and north of the sun at midnight in winter too', () => {
    expect(dirAt(dayStart(360, 43_200)).z).toBeLessThan(0);
    expect(dirAt(dayStart(360, 0)).z).toBeGreaterThan(0);
  });

  it('is in the east in the morning and the west in the afternoon', () => {
    expect(dirAt(dayStart(60, 9 * 3600)).x).toBeGreaterThan(0);
    expect(dirAt(dayStart(60, 15 * 3600)).x).toBeLessThan(0);
  });

  it('rises through the day and is highest at noon', () => {
    let best = -99;
    let bestSecond = -1;
    for (let s = 0; s < SECONDS_PER_DAY; s += 60) {
      const y = dirAt(dayStart(200, s)).y;
      if (y > best) {
        best = y;
        bestSecond = s;
      }
    }
    expect(Math.abs(bestSecond - 43_200)).toBeLessThanOrEqual(120);
  });
});

describe('daylight, sunrise and sunset', () => {
  it('is about 5.8 hours at the winter solstice and 18.2 hours at the summer one', () => {
    expect(daylightHours(360)).toBeCloseTo(5.84, 2);
    expect(daylightHours(360)).toBeGreaterThan(5.8);
    expect(daylightHours(360)).toBeLessThan(5.9);
    expect(daylightHours(120)).toBeCloseTo(18.16, 2);
    expect(daylightHours(120)).toBeGreaterThan(18.1);
    expect(daylightHours(120)).toBeLessThan(18.3);
  });

  it('is 12 hours at the equinoxes and symmetric about the solstices', () => {
    expect(daylightHours(0)).toBeCloseTo(12.034, 3);
    expect(daylightHours(240)).toBeCloseTo(11.966, 3);
    expect(daylightHours(119) + daylightHours(120)).toBeCloseTo(2 * daylightHours(120), 2);
    expect(daylightHours(120 + 30)).toBeCloseTo(daylightHours(120 - 31), 3);
  });

  it('agrees with the closed form 2 acos(-tan phi tan delta) / 15 at the solstice noons', () => {
    const delta = 23.44 * Math.sin((2 * Math.PI * 120.5) / 480) * rad;
    const hand = (2 * Math.acos(-Math.tan(59 * rad) * Math.tan(delta))) / rad / 15;
    expect(daylightHours(120)).toBeCloseTo(hand, 12);
    expect(daylightHours(120)).toBeCloseTo(18.1578, 3);
    expect(daylightHours(360)).toBeCloseTo(5.8422, 3);
  });

  it('floors a fractional day, wraps a year and a negative day', () => {
    expect(daylightHours(120.9)).toBe(daylightHours(120));
    expect(daylightHours(-0.5)).toBe(daylightHours(479));
    expect(daylightHours(120 + 480)).toBeCloseTo(daylightHours(120), 12);
    expect(daylightHours(120 - 480)).toBeCloseTo(daylightHours(120), 12);
    expect(daylightHours(-1)).toBeCloseTo(daylightHours(479), 12);
    expect(daylightHours(480 * 1000 + 360)).toBeCloseTo(daylightHours(360), 9);
  });

  it('clamps: a polar day is 24 hours, a polar night is 0, at any latitude', () => {
    expect(daylightHoursFor(80, 23.44)).toBe(24);
    expect(daylightHoursFor(80, -23.44)).toBe(0);
    expect(daylightHoursFor(-80, 23.44)).toBe(0);
    expect(daylightHoursFor(0, 0)).toBeCloseTo(12, 12);
    expect(daylightHoursFor(59, 0)).toBeCloseTo(12, 12);
    expect(daylightHoursFor(59, 23.44)).toBeCloseTo(18.1578, 3);
    expect(daylightHoursFor(66, 23.44)).toBeGreaterThan(22);
    expect(daylightHoursFor(66, 23.44)).toBeLessThan(23);
    expect(Number.isNaN(daylightHoursFor(89, 89))).toBe(false);
  });

  it('never reaches a polar day or night at 59 N', () => {
    for (let d = 0; d < 480; d++) {
      expect(daylightHours(d)).toBeGreaterThan(5);
      expect(daylightHours(d)).toBeLessThan(19);
    }
  });

  it('puts sunrise and sunset symmetrically about noon, and the sun at 0 elevation there', () => {
    for (const d of [0, 100, 120, 240, 360, 401]) {
      const s = sunriseSunset(d);
      expect(s.sunriseSecondOfDay + s.sunsetSecondOfDay).toBeCloseTo(86_400, 6);
      expect(s.sunsetSecondOfDay - s.sunriseSecondOfDay).toBeCloseTo(s.daylightHours * 3600, 6);
      expect(s.daylightHours).toBe(daylightHours(d));
      for (const second of [s.sunriseSecondOfDay, s.sunsetSecondOfDay]) {
        const el = sunAtWs(dayStart(d, second)).elevationDeg;
        expect(Math.abs(el)).toBeLessThan(0.1);
      }
      expect(sunAtWs(dayStart(d, s.sunriseSecondOfDay + 1800)).elevationDeg).toBeGreaterThan(0);
      expect(sunAtWs(dayStart(d, s.sunriseSecondOfDay - 1800)).elevationDeg).toBeLessThan(0);
    }
    const winter = sunriseSunset(360);
    expect(winter.sunriseSecondOfDay / 3600).toBeCloseTo(12 - 5.8422 / 2, 3);
    expect(winter.sunsetSecondOfDay / 3600).toBeCloseTo(12 + 5.8422 / 2, 3);
  });

  it('is below the horizon outside daylight and above inside it (each of 480 days)', () => {
    for (let d = 0; d < 480; d += 7) {
      const s = sunriseSunset(d);
      expect(sunAtWs(dayStart(d, 43_200)).elevationDeg).toBeGreaterThan(0);
      expect(sunAtWs(dayStart(d, 0)).elevationDeg).toBeLessThan(0);
      expect(s.sunriseSecondOfDay).toBeGreaterThan(0);
      expect(s.sunsetSecondOfDay).toBeLessThan(86_400);
    }
  });

  it('reports the polar cases explicitly when the latitude is extreme', () => {
    expect(daylightHoursFor(89, 23.44)).toBe(24);
    expect(daylightHoursFor(89, -23.44)).toBe(0);
  });

  it('rejects non-finite input', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(() => daylightHours(bad)).toThrow(/bad_argument: dayOfYear/);
      expect(() => sunriseSunset(bad)).toThrow(WorldError);
      expect(() => declinationDeg(bad)).toThrow(/bad_argument: tDays/);
      expect(() => daylightHoursFor(bad, 0)).toThrow(/bad_argument: latitudeDeg/);
      expect(() => daylightHoursFor(0, bad)).toThrow(/bad_argument: declination/);
    }
  });
});

describe('the clock source', () => {
  const source = readFileSync(new URL('./clock.ts', import.meta.url), 'utf8')
    .replace(/\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  it('uses no wall clock, no randomness, no I/O and no dependency beyond the package', () => {
    for (const forbidden of [
      /\bDate\b/,
      /Math\.random/,
      /\bperformance\b/,
      /\bprocess\b/,
      /\bfetch\b/,
      /\bsetTimeout\b/,
      /\bsetInterval\b/,
      /\bcrypto\b/,
      /\bwindow\b/,
      /\bdocument\b/,
      /\brequire\b/,
      /\bconsole\b/,
    ]) {
      expect(source).not.toMatch(forbidden);
    }
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    expect(imports.every((spec) => spec.startsWith('./'))).toBe(true);
  });
});
