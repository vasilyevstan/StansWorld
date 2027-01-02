#!/usr/bin/env python3
"""Regenerates clock-sun.json, the golden table for packages/world/src/clock.ts.

FOR REGENERATION ONLY: this script is NOT run in CI. CI compares the committed table with the
TypeScript code, in Node and in Chromium. Regenerate only when a ruling in docs/WORLD.md changes:

    python3 packages/world/golden/clock-sun.gen.py > packages/world/golden/clock-sun.json
    npx prettier --write packages/world/golden/clock-sun.json

It is deliberately an independent formulation and shares no code with clock.ts:
  * time is exact rational arithmetic (fractions), never float modulo;
  * the sun is a rotation of the equatorial unit vector into the local horizon frame and the
    azimuth comes from atan2 of its east and north components (clock.ts uses the closed form
    sin(el) = sin(phi) sin(d) + cos(phi) cos(d) cos(H) and a law-of-sines azimuth);
  * daylight is the numeric root of elevation(H) = 0 found by bisection, not 2 acos(-tan tan) / 15.
Rulings: day 0 is the first world day, dayOfYear = day mod 480, 120 days a season, the last 12 days
of a season blend into the next (smoothstep, ending at the boundary), declination
23.44 sin(2 pi t / 480) with t in fractional days from the vernal equinox, latitude 59 N, solar
time = secondOfDay (noon at 12:00), azimuth 0 = north clockwise.
"""

import json
import math
from fractions import Fraction

EPOCH_MS = 1_800_000_000_000
LATITUDE = 59.0
TILT = 23.44
DAY = 86_400
SEASONS = ["spring", "summer", "autumn", "winter"]


def declination(t):
    return TILT * math.sin(2.0 * math.pi * t / 480.0)


def horizon_vector(t_days, second_of_day):
    """Unit vector to the sun as (east, north, up)."""
    dec = math.radians(declination(t_days))
    lat = math.radians(LATITUDE)
    hour_angle = math.radians(15.0 * (second_of_day / 3600.0 - 12.0))
    # Equatorial frame: x toward the meridian at the equator, y west, z the celestial pole.
    x = math.cos(dec) * math.cos(hour_angle)
    y = math.cos(dec) * math.sin(hour_angle)
    z = math.sin(dec)
    # Rotate about the west axis by the colatitude into (south, west, up).
    south = x * math.sin(lat) - z * math.cos(lat)
    up = x * math.cos(lat) + z * math.sin(lat)
    return (-y, -south, up)


def elevation_azimuth(t_days, second_of_day):
    east, north, up = horizon_vector(t_days, second_of_day)
    elevation = math.degrees(math.atan2(up, math.hypot(east, north)))
    azimuth = math.degrees(math.atan2(east, north)) % 360.0
    return elevation, azimuth


def daylight_hours(day_of_year):
    """Hours with the sun above the horizon, declination at the day's solar noon, by bisection."""
    t = day_of_year + 0.5

    def elevation_at_hour_angle(degrees):
        dec = math.radians(declination(t))
        lat = math.radians(LATITUDE)
        h = math.radians(degrees)
        east, north, up = (
            -math.cos(dec) * math.sin(h),
            -(math.cos(dec) * math.cos(h) * math.sin(lat) - math.sin(dec) * math.cos(lat)),
            math.cos(dec) * math.cos(h) * math.cos(lat) + math.sin(dec) * math.sin(lat),
        )
        return up

    if elevation_at_hour_angle(180.0) > 0:
        return 24.0
    if elevation_at_hour_angle(0.0) <= 0:
        return 0.0
    low, high = 0.0, 180.0
    for _ in range(200):
        mid = (low + high) / 2.0
        if elevation_at_hour_angle(mid) > 0:
            low = mid
        else:
            high = mid
    return 2.0 * low / 15.0


def smoothstep(x):
    x = min(1.0, max(0.0, x))
    return x * x * (3.0 - 2.0 * x)


def row(name, offset_ms):
    offset_ms = Fraction(offset_ms)
    assert offset_ms.denominator == 1
    seconds = offset_ms * 60 / 1000  # exact world seconds
    day = math.floor(seconds / DAY)
    second_of_day = seconds - day * DAY
    assert 0 <= second_of_day < DAY
    day_of_year = day % 480
    year = day // 480
    season_index = day_of_year // 120
    day_of_season = day_of_year % 120
    fractional = Fraction(day_of_season) + second_of_day / DAY
    if fractional < 108:
        blend = {"from": SEASONS[season_index], "to": SEASONS[season_index], "t": 0.0}
    else:
        blend = {
            "from": SEASONS[season_index],
            "to": SEASONS[(season_index + 1) % 4],
            "t": smoothstep(float((fractional - 108) / 12)),
        }
    t_days = float(Fraction(day_of_year) + second_of_day / DAY)
    sod = float(second_of_day)
    elevation, azimuth = elevation_azimuth(t_days, sod)
    return {
        "name": name,
        "offsetMs": int(offset_ms),
        "worldSeconds": float(seconds),
        "year": int(year),
        "dayOfYear": int(day_of_year),
        "season": SEASONS[season_index],
        "dayOfSeason": int(day_of_season),
        "secondOfDay": sod,
        "blend": blend,
        "declinationDeg": declination(t_days),
        "elevationDeg": elevation,
        "azimuthDeg": azimuth,
        "daylightHours": daylight_hours(int(day_of_year)),
    }


def at(day, second=0):
    """Real-time offset in ms of world day `day` (0-based, may be negative) and second of day."""
    return (Fraction(day * DAY + second) * 1000 / 60)


def rounded_3s(seconds):
    """A whole number of 3 world seconds, so the offset is a whole number of real milliseconds."""
    return int(round(seconds / 3.0)) * 3


def sunrise_second(day_of_year):
    return rounded_3s(DAY / 2 - daylight_hours(day_of_year) * 1800.0)


def sunset_second(day_of_year):
    return rounded_3s(DAY / 2 + daylight_hours(day_of_year) * 1800.0)


MS_BEFORE = Fraction(-1)
AFTER_3S = Fraction(50)  # 50 real ms = 3 world seconds

rows = [
    row("world start: spring day 1, 09:00", at(0, 9 * 3600)),
    row("equinox sunrise: day 0", at(0, sunrise_second(0))),
    row("equinox noon: day 0", at(0, 43_200)),
    row("summer solstice noon: day 120", at(120, 43_200)),
    row("summer solstice midnight: day 120", at(120, 0)),
    row("summer solstice sunrise: day 120", at(120, sunrise_second(120))),
    row("summer solstice sunset: day 120", at(120, sunset_second(120))),
    row("autumn equinox sunset: day 240", at(240, sunset_second(240))),
    row("winter solstice noon: day 360", at(360, 43_200)),
    row("winter solstice sunrise: day 360", at(360, sunrise_second(360))),
    row("winter solstice sunset: day 360", at(360, sunset_second(360))),
    row("last instant of spring (119/120)", at(120) + MS_BEFORE),
    row("first second of summer (119/120)", at(120) + AFTER_3S),
    row("last instant of summer (239/240)", at(240) + MS_BEFORE),
    row("first second of autumn (239/240)", at(240) + AFTER_3S),
    row("last instant of autumn (359/360)", at(360) + MS_BEFORE),
    row("first second of winter (359/360)", at(360) + AFTER_3S),
    row("last instant of the year (479/0)", at(480) + MS_BEFORE),
    row("first second of the next year (479/0)", at(480) + AFTER_3S),
    row("spring blend start: season day 108", at(108)),
    row("spring blend just after start: day 108, 12:00", at(108, 43_200)),
    row("spring blend middle: season day 114", at(114)),
    row("autumn blend middle: season day 114", at(240 + 114)),
    row("winter blend late: day 479, 12:00", at(479, 43_200)),
    row("winter blend start: day 468", at(468)),
    row("negative worldSeconds: one world hour before the epoch", at(0, -3600)),
    row("negative worldSeconds: day -1 noon", at(-1, 43_200)),
    row("a fractional world second (odd real millisecond)", Fraction(1_234_567_891)),
    row("year 1,000: day 200, 14:00", at(480 * 1000 + 200, 14 * 3600)),
    row("year 1,000: 3 world seconds before the end of the year", at(480 * 1001) - AFTER_3S),
]

print(json.dumps({"epochMs": EPOCH_MS, "latitudeDeg": LATITUDE, "axialTiltDeg": TILT, "rows": rows}, indent=2))
