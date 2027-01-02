import { WorldError } from './errors';

// The world runs 60x faster than real time: one world day is 24 real minutes.
export const TIME_SCALE = 60;
export const SECONDS_PER_DAY = 86_400;
export const DAYS_PER_SEASON = 120;
export const DAYS_PER_YEAR = 480;

// World seconds since the world's epoch, derived from the wall clock so no time is ever sent.
export function worldSeconds(nowMs: number, epochMs: number): number {
  return ((nowMs - epochMs) * TIME_SCALE) / 1000;
}

export const SEASONS = ['spring', 'summer', 'autumn', 'winter'] as const;
export type Season = (typeof SEASONS)[number];

// The last BLEND_DAYS world days of a season fade into the next one, ending exactly at the
// boundary; the next season is then fully present from its first instant.
export const BLEND_DAYS = 12;
export const BLEND_START_DAY = DAYS_PER_SEASON - BLEND_DAYS;

// A fixed latitude and the earth's axial tilt. Day 0 of a year is the vernal equinox, the start of
// spring; the summer solstice is day 120, the autumn equinox day 240, the winter solstice day 360.
export const LATITUDE_DEG = 59;
export const AXIAL_TILT_DEG = 23.44;

const DEG = Math.PI / 180;
const SECONDS_PER_HOUR = 3600;
const DEGREES_PER_HOUR = 15;

export interface SeasonBlend {
  from: Season;
  to: Season;
  // 0 = all `from`, 1 = all `to`. Exactly 0 (and from == to) outside the blend window.
  t: number;
}

export interface WorldTime {
  // World seconds since the epoch (negative before it).
  seconds: number;
  // Whole world days since the epoch; the world starts on day 0 (negative before it).
  day: number;
  // 0..479, floor-modulo of `day`.
  dayOfYear: number;
  // Whole world years since the epoch (negative before it).
  year: number;
  // [0, 86,400).
  secondOfDay: number;
  // secondOfDay / 3600, [0, 24).
  hour: number;
  season: Season;
  // 0..119.
  dayOfSeason: number;
  blend: SeasonBlend;
}

function finite(value: number, name: string): number {
  if (!Number.isFinite(value)) throw new WorldError('bad_argument', `${name} must be finite`);
  return value;
}

function floorMod(value: number, modulus: number): number {
  return value - Math.floor(value / modulus) * modulus;
}

function smoothstep(x: number): number {
  return x * x * (3 - 2 * x);
}

// The world calendar at a wall-clock instant, from nothing but (nowMs, epochMs).
export function worldTime(nowMs: number, epochMs: number): WorldTime {
  finite(nowMs, 'nowMs');
  finite(epochMs, 'epochMs');
  const seconds = finite(worldSeconds(nowMs, epochMs), 'worldSeconds');

  let day = Math.floor(seconds / SECONDS_PER_DAY);
  let secondOfDay = seconds - day * SECONDS_PER_DAY;
  // 86,400 plus a tiny negative second rounds to 86,400 itself; fold that into the next day.
  if (secondOfDay >= SECONDS_PER_DAY) {
    day += 1;
    secondOfDay -= SECONDS_PER_DAY;
  }

  const dayOfYear = floorMod(day, DAYS_PER_YEAR);
  const year = Math.floor(day / DAYS_PER_YEAR);
  const seasonIndex = Math.floor(dayOfYear / DAYS_PER_SEASON);
  const dayOfSeason = dayOfYear - seasonIndex * DAYS_PER_SEASON;
  const season = SEASONS[seasonIndex] as Season;

  const fractionalDayOfSeason = dayOfSeason + secondOfDay / SECONDS_PER_DAY;
  const blend: SeasonBlend =
    fractionalDayOfSeason < BLEND_START_DAY
      ? { from: season, to: season, t: 0 }
      : {
          from: season,
          to: SEASONS[(seasonIndex + 1) % SEASONS.length] as Season,
          t: smoothstep((fractionalDayOfSeason - BLEND_START_DAY) / BLEND_DAYS),
        };

  return {
    seconds,
    day,
    dayOfYear,
    year,
    secondOfDay,
    hour: secondOfDay / SECONDS_PER_HOUR,
    season,
    dayOfSeason,
    blend,
  };
}

// World axes: +x east, +y up, +z north.
export interface SunDirection {
  x: number;
  y: number;
  z: number;
}

export interface Sun {
  declinationDeg: number;
  // 15 degrees an hour from solar noon (12:00), negative in the morning.
  hourAngleDeg: number;
  // Geometric altitude above the horizon, degrees; negative at night.
  elevationDeg: number;
  // 0 = north, 90 = east, 180 = south, clockwise, [0, 360).
  azimuthDeg: number;
  // Unit vector from the ground toward the sun.
  direction: SunDirection;
}

// Solar declination in degrees at `tDays` fractional world days since the vernal equinox.
export function declinationDeg(tDays: number): number {
  finite(tDays, 'tDays');
  return AXIAL_TILT_DEG * Math.sin((2 * Math.PI * floorMod(tDays, DAYS_PER_YEAR)) / DAYS_PER_YEAR);
}

// The sun for a world time. Local solar time is the world's secondOfDay: solar noon is 12:00
// exactly (no equation of time, longitude, refraction or disc radius).
export function sunAt(time: Pick<WorldTime, 'dayOfYear' | 'secondOfDay'>): Sun {
  finite(time.dayOfYear, 'dayOfYear');
  finite(time.secondOfDay, 'secondOfDay');
  const tDays = time.dayOfYear + time.secondOfDay / SECONDS_PER_DAY;
  const declination = declinationDeg(tDays);
  const hourAngleDeg = DEGREES_PER_HOUR * (time.secondOfDay / SECONDS_PER_HOUR - 12);

  const phi = LATITUDE_DEG * DEG;
  const delta = declination * DEG;
  const hourAngle = hourAngleDeg * DEG;
  const east = -Math.cos(delta) * Math.sin(hourAngle);
  const north =
    Math.sin(delta) * Math.cos(phi) - Math.cos(delta) * Math.sin(phi) * Math.cos(hourAngle);
  const up =
    Math.sin(phi) * Math.sin(delta) + Math.cos(phi) * Math.cos(delta) * Math.cos(hourAngle);

  let azimuthDeg = Math.atan2(east, north) / DEG;
  if (azimuthDeg < 0) azimuthDeg += 360;
  if (azimuthDeg >= 360) azimuthDeg -= 360;
  const length = Math.hypot(east, north, up);
  return {
    declinationDeg: declination,
    hourAngleDeg,
    elevationDeg: Math.atan2(up, Math.hypot(east, north)) / DEG,
    azimuthDeg,
    direction: { x: east / length, y: up / length, z: north / length },
  };
}

// Hours of daylight at a latitude and declination: the sun is above the geometric horizon for
// 2 acos(-tan(latitude) tan(declination)) / 15 hours, 24 in a polar day and 0 in a polar night.
export function daylightHoursFor(latitudeDeg: number, declination: number): number {
  finite(latitudeDeg, 'latitudeDeg');
  finite(declination, 'declination');
  const cosHourAngle = -Math.tan(latitudeDeg * DEG) * Math.tan(declination * DEG);
  if (cosHourAngle >= 1) return 0;
  if (cosHourAngle <= -1) return 24;
  return (2 * Math.acos(cosHourAngle)) / DEG / DEGREES_PER_HOUR;
}

// Daylight hours of a world day (its fractional part is dropped), with the declination of that
// day's solar noon; a day number outside 0..479 wraps around the year.
export function daylightHours(dayOfYear: number): number {
  finite(dayOfYear, 'dayOfYear');
  const day = floorMod(Math.floor(dayOfYear), DAYS_PER_YEAR);
  return daylightHoursFor(LATITUDE_DEG, declinationDeg(day + 0.5));
}

export interface SunriseSunset {
  // Seconds of the solar day at which the sun crosses elevation 0, symmetric about noon.
  sunriseSecondOfDay: number;
  sunsetSecondOfDay: number;
  daylightHours: number;
}

export function sunriseSunset(dayOfYear: number): SunriseSunset {
  const hours = daylightHours(dayOfYear);
  const half = (hours * SECONDS_PER_HOUR) / 2;
  return {
    sunriseSecondOfDay: SECONDS_PER_DAY / 2 - half,
    sunsetSecondOfDay: SECONDS_PER_DAY / 2 + half,
    daylightHours: hours,
  };
}
