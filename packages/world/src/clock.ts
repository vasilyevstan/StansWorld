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

const TIME_INPUT_LIMIT = 8.64e15;

function finite(value: number, name: string): number {
  if (!Number.isFinite(value)) throw new WorldError('bad_argument', `${name} must be finite`);
  return value;
}

// The one input domain of every time-like argument: finite and within +-8.64e15 (the range of a
// JavaScript Date in milliseconds, about year 1,000,000 of the world). Inside it every output is
// in range; low digits of the sun's angles degrade beyond about year 1,000,000.
function inDomain(value: number, name: string): number {
  if (!Number.isFinite(value) || Math.abs(value) > TIME_INPUT_LIMIT) {
    throw new WorldError('bad_argument', `${name} must be finite and within ±8.64e15`);
  }
  return value;
}

function floorMod(value: number, modulus: number): number {
  return value - Math.floor(value / modulus) * modulus;
}

function smoothstep(x: number): number {
  return x * x * (3 - 2 * x);
}

// The world calendar at a wall-clock instant, from nothing but (nowMs, epochMs). Both must be
// finite and within +-8.64e15; every field is then in range.
export function worldTime(nowMs: number, epochMs: number): WorldTime {
  inDomain(nowMs, 'nowMs');
  inDomain(epochMs, 'epochMs');
  const seconds = worldSeconds(nowMs, epochMs);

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

function declination(tDays: number): number {
  return AXIAL_TILT_DEG * Math.sin((2 * Math.PI * floorMod(tDays, DAYS_PER_YEAR)) / DAYS_PER_YEAR);
}

// Solar declination in degrees at `tDays` fractional world days since the vernal equinox
// (finite, within +-8.64e15).
export function declinationDeg(tDays: number): number {
  return declination(inDomain(tDays, 'tDays'));
}

// The sun for a world time. Local solar time is the world's secondOfDay: solar noon is 12:00
// exactly (no equation of time, longitude, refraction or disc radius). dayOfYear and secondOfDay
// must each be finite and within +-8.64e15; outputs are then in range. A secondOfDay outside
// [0, 86400) carries whole days into the day count: {d, s + 86400} equals {d + 1, s} in every
// field except hourAngleDeg, which stays unwrapped and differs by 360 up to the rounding of the
// angle itself, for every second count in the domain. The time of day is kept at every
// dayOfYear in the domain, whole or fractional.
export function sunAt(time: Pick<WorldTime, 'dayOfYear' | 'secondOfDay'>): Sun {
  inDomain(time.dayOfYear, 'dayOfYear');
  inDomain(time.secondOfDay, 'secondOfDay');
  const carry = Math.floor(time.secondOfDay / SECONDS_PER_DAY);
  const second = time.secondOfDay - carry * SECONDS_PER_DAY;
  const tDays =
    floorMod(
      floorMod(time.dayOfYear, DAYS_PER_YEAR) + floorMod(carry, DAYS_PER_YEAR),
      DAYS_PER_YEAR,
    ) +
    second / SECONDS_PER_DAY;
  const declinationValue = declination(tDays);
  const hourAngleDeg = DEGREES_PER_HOUR * (time.secondOfDay / SECONDS_PER_HOUR - 12);

  const phi = LATITUDE_DEG * DEG;
  const delta = declinationValue * DEG;
  const hourAngle = DEGREES_PER_HOUR * (second / SECONDS_PER_HOUR - 12) * DEG;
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
    declinationDeg: declinationValue,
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
// day's solar noon; a day number outside 0..479 wraps around the year. dayOfYear must be finite
// and within +-8.64e15; the result is then in [5, 19] at the world's latitude.
export function daylightHours(dayOfYear: number): number {
  inDomain(dayOfYear, 'dayOfYear');
  const day = floorMod(Math.floor(dayOfYear), DAYS_PER_YEAR);
  return daylightHoursFor(LATITUDE_DEG, declination(day + 0.5));
}

export interface SunriseSunset {
  // Seconds of the solar day at which the sun's centre is on the geometric horizon for the
  // declination of that day's solar noon (the one daylightHours uses): symmetric about 12:00,
  // so sunsetSecondOfDay - sunriseSecondOfDay = 3600 * daylightHours. Because the declination
  // moves during the day, sunAt reads up to 0.072 degree from the horizon at these times, and
  // the exact crossings are up to 37 world seconds away (measured over all 480 days). Use sunAt
  // when exact elevation matters.
  sunriseSecondOfDay: number;
  sunsetSecondOfDay: number;
  daylightHours: number;
}

// Same domain as daylightHours.
export function sunriseSunset(dayOfYear: number): SunriseSunset {
  const hours = daylightHours(dayOfYear);
  const half = (hours * SECONDS_PER_HOUR) / 2;
  return {
    sunriseSecondOfDay: SECONDS_PER_DAY / 2 - half,
    sunsetSecondOfDay: SECONDS_PER_DAY / 2 + half,
    daylightHours: hours,
  };
}
