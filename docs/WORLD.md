# World

Status: `packages/world` holds the world clock, the calendar and sun (M3-clock), the binary world formats, the walking surface and
nav sampling, the movement validator, the wake and spawn rules, `worldHash` and a generated test
world (M2a-2a). Biomes, seasons and weather arrive in M1 to M4; the real island arrives in M4.

## Clock

The world runs at 60 times real time and is derived from the wall clock, so it is never sent.

| Unit   | World          | Real time |
| ------ | -------------- | --------- |
| Day    | 86,400 seconds | 24 min    |
| Season | 120 days       | 2 days    |
| Year   | 480 days       | 8 days    |

`worldSeconds(nowMs, epochMs) = (nowMs - epochMs) * 60 / 1000`. The epoch is stored in the database
at first boot, so time keeps advancing across restarts. The world starts in spring on day 1 at 09:00.

### Calendar and sun (`packages/world/src/clock.ts`)

Everything below is a pure function of `(nowMs, epochMs)`: no `Date`, no randomness, no I/O and no
dependency beyond the package, so the title screen, the client and the server agree on time of day,
season and sun with nothing on the wire. The goldens prove it in Node and in Chromium.

- **Indexing.** `worldTime(nowMs, epochMs)` returns `{ seconds, day, dayOfYear, year, secondOfDay,
hour, season, dayOfSeason, blend }`. Day 1 of the world is `day = 0` (the server sets the world
  start to `worldSeconds = 9 * 3600`), `dayOfYear = day mod 480` in 0..479, `secondOfDay` in
  [0, 86,400), `hour = secondOfDay / 3600`. Modulo is floor-modulo, so a client clock before the
  epoch gives `day = -1`, `dayOfYear = 479`, `year = -1`, never a negative day of year. A
  non-finite input throws `WorldError('bad_argument')`.
- **Input domain.** Every time-like argument (`worldTime`'s `nowMs` and `epochMs`, `declinationDeg`'s
  `tDays`, `sunAt`'s `dayOfYear` and `secondOfDay`, `daylightHours` and `sunriseSunset`'s
  `dayOfYear`) must be finite and within ±8.64e15, otherwise `WorldError('bad_argument')` naming the
  argument. For every accepted input all outputs are in range (`secondOfDay` in [0, 86,400),
  `dayOfYear` in 0..479, azimuth in [0, 360), daylight in [5, 19]). Beyond about year 1,000,000 the
  low digits of the sun's angles lose accuracy. `daylightHoursFor` keeps its finite-only check
  (always in [0, 24]); `worldSeconds` is unchecked arithmetic, the checks live in its callers.
- **Seasons.** `dayOfYear` 0..119 spring, 120..239 summer, 240..359 autumn, 360..479 winter;
  `dayOfSeason` 0..119. A new season is fully present from its first instant.
- **Seasonal blend.** `blend = { from, to, t }`. It is `t = 0`, `from == to` until fractional
  `dayOfSeason` 108 (`BLEND_START_DAY = 120 - BLEND_DAYS`); then `t = smoothstep((f - 108) / 12)`
  with `to` the next season, reaching 1 at the boundary, where the next season starts with `t = 0`
  (also winter to spring, the year wrap). The 12 days therefore end at the boundary rather than being
  centred on it. The world start is pure spring.
- **Sun.** Latitude `LATITUDE_DEG = 59`, axial tilt `AXIAL_TILT_DEG = 23.44`. With
  `t = dayOfYear + secondOfDay / 86,400` (fractional days from the vernal equinox at the start of
  spring), declination is `23.44 sin(2 pi t / 480)` degrees: equinoxes at `t = 0` and 240, summer
  solstice at 120, winter solstice at 360. Local solar time is `secondOfDay` (solar noon at 12:00
  exactly); there is no equation of time, longitude, refraction or disc radius. Hour angle is
  `15 * (hour - 12)` degrees and `sin(el) = sin(phi) sin(d) + cos(phi) cos(d) cos(H)`.
  `sunAt(time)` returns `{ declinationDeg, hourAngleDeg, elevationDeg, azimuthDeg, direction }`;
  azimuth is 0 = north, 90 = east, 180 = south, clockwise, in [0, 360). A `secondOfDay` outside
  [0, 86400) carries whole days into the day count: `{d, s + 86400}` equals `{d + 1, s}` in every
  field except `hourAngleDeg`, which stays unwrapped and differs by 360 up to the rounding of the
  angle itself, for every second count in the domain; the time of day is kept at every `dayOfYear`
  in the domain, whole or fractional.
- **Daylight.** `daylightHours(dayOfYear)` is `2 acos(-tan(phi) tan(d)) / 15` with the declination of
  that day's solar noon (a fractional day is floored, a day outside 0..479 wraps), clamped to 24 and
  0 for polar day and night (`daylightHoursFor(latitudeDeg, declinationDeg)`; 59 N never reaches
  them). It is about 5.84 h at the winter solstice and 18.16 h at the summer one.
  `sunriseSunset(day)` returns the times at which the sun's centre is on the geometric horizon for
  the declination of that day's solar noon (the one `daylightHours` uses): symmetric about 12:00,
  `sunsetSecondOfDay - sunriseSecondOfDay = 3600 * daylightHours`. The declination moves during
  the day, so `sunAt` reads up to 0.072 degree from the horizon at these times and the exact
  crossings are up to 37 world seconds away (measured over all 480 days; a start-of-day or
  end-of-day declination gives 0.20 degree and 95 s). Use `sunAt` when exact elevation matters.
  Noon elevation is 54.44 at the summer solstice and 7.56 at the winter one.
- **Axes.** World +x east, +y up, +z north, the client's camera at yaw 0 looking along +z (the scene
  maps world (x, y, z) to (x, y, -z), `apps/web/src/render/space.ts`). `sun.direction` is the unit
  vector from the ground toward the sun, `(cos el sin az, sin el, cos el cos az)`. At summer solstice
  noon it points south (z < 0); at sunrise x > 0 and at sunset x < 0.

#### Goldens

`packages/world/golden/clock-sun.json` holds 30 rows, each a real-time offset in ms from an epoch
with the expected calendar, blend, declination, elevation, azimuth and daylight. It is generated by
`packages/world/golden/clock-sun.gen.py`, an independent formulation (exact rational time, a rotation
of the equatorial vector into the horizon frame with `atan2`, daylight by bisection) that is not run
in CI. Regenerate it only when a ruling above changes:

```sh
python3 packages/world/golden/clock-sun.gen.py > packages/world/golden/clock-sun.json
npx prettier --write packages/world/golden/clock-sun.json
```

`clock.test.ts` compares the code with the table (0.001 degree, 1e-6 for times; the plan's 0.5 degree
bound too) and proves the comparison can fail: a shifted epoch, an elevation off by 0.6 degree, a
season boundary off by one day and a mirrored azimuth each report failures. `tests/e2e/clock.spec.ts`
evaluates the same file in Chromium through the dev server (`clock.golden.ts` is not exported from
the package index, so it never reaches the web bundle).

## Island (design, built in M1 to M4)

One island, 1,024 m square, surrounded by sea. Each biome has one hero landmark.

| Biome           | Hero landmark                 |
| --------------- | ----------------------------- |
| Beach and coast | Lighthouse                    |
| Meadow          | Old windmill                  |
| Forest          | Campsite                      |
| Swamp           | Crashed satellite             |
| Mountains       | Summit observatory and mast   |
| Ponds and river | Waterfall with a stone bridge |

The walking surface is one shared function, `groundY(x, z)`, intended to be used by client and
server (client prediction and server validation are integration work for M2a-3 and M2b, not shipped
yet), so no message ever carries a height.

## World code (`packages/world`)

Pure and deterministic. It runs unchanged in Node and in browsers: no `node:` imports, no `Buffer`,
only typed arrays (`Uint8Array` for file bytes, plus `Uint16Array`, `Uint32Array` and
`Float64Array` internally) and `DataView`. It depends only on `@stansworld/protocol` (motion states,
`quantise` / `dequantise`, `WORLD_SIZE_M`, `ProtocolError`). Positions, sizes and heights are metres (yaw is radians, time is
milliseconds, validator positions on the wire are quantised u16 steps of 1/64 m); x and z are the
ground axes and y is up.

### Errors

Malformed binary data and invalid arguments throw one typed error, `WorldError`, with a `code`
(the guarantees below hold for plain records of ordinary numbers: no getters, no Symbols; a Symbol
field throws a raw `TypeError`):
`bad_length` (truncated or extra bytes), `bad_magic` (wrong magic or version), `bad_value` (a value
outside its range, a reserved field that is not zero), `bad_argument` (not a `Uint8Array`, a
non-finite or outside-the-world position, a non-finite time, an invalid authority, an invalid id,
a nav override looser than the plan limits, an unknown fixture variant) and `no_walkable` (nothing
walkable to wake or spawn on). A malformed deck record given to `writeDecks` (a hole, `undefined`,
`null`, a non-object) is `bad_value`. The one exception is a MOVE given to the validator: a bad field or a reserved or undefined
state throws the protocol's `ProtocolError`, with the codes the codec uses (`bad_value`,
`reserved_state`).

### Binary formats (all little-endian)

Parsers are strict: exact length, exact magic, value ranges; trailing bytes are an error. Parsers
copy their input (a Node `Buffer` view is never kept). Writers validate the same rules, so
`write(parse(bytes))` equals `bytes` for every input a parser accepts, and, for plain
records of ordinary numbers (no getters, no Symbols), a writer never emits a file its own parser
rejects. Floats are f32, so a value read back is the f32-rounded one, and the
deck writer's range checks apply to the values after f32 rounding.

**terrain.bin** (526,354 bytes)

| Offset | Size          | Field                                                     |
| ------ | ------------- | --------------------------------------------------------- |
| 0      | 4             | magic `SWT1` (the 1 is the format version)                |
| 4      | u16           | width, must be 513                                        |
| 6      | u16           | height, must be 513                                       |
| 8      | f32           | minY, finite, \|minY\| ≤ 4096, minY ≤ maxY                |
| 12     | f32           | maxY, finite, \|maxY\| ≤ 4096                             |
| 16     | 513 × 513 u16 | samples, row-major (z rows, x columns), value 0 to 65,535 |

Sample (column i, row j) sits at x = 2 i, z = 2 j. `y = minY + v / 65535 * (maxY - minY)`.
`heightsToTerrain(heights)` quantises a 513 × 513 array of metres (minY and maxY are the f32-rounded
extremes).

**decks.bin** (8 + 24 × count bytes)

| Offset       | Size | Field                               |
| ------------ | ---- | ----------------------------------- |
| 0            | 4    | magic `SWD1`                        |
| 4            | u16  | count                               |
| 6            | u16  | reserved, must be 0                 |
| 8 + 24 k + 0 | f32  | centreX, 0 to 1024                  |
| + 4          | f32  | centreZ, 0 to 1024                  |
| + 8          | f32  | halfX, greater than 0, at most 1024 |
| + 12         | f32  | halfZ, greater than 0, at most 1024 |
| + 16         | f32  | yaw in radians, \|yaw\| ≤ 7         |
| + 20         | f32  | topY, \|topY\| ≤ 4096               |

A deck is an oriented rectangle, one level only. Its local x axis is (cos yaw, sin yaw) and its local
z axis is (-sin yaw, cos yaw) in world (x, z). A point is on the deck when its local offset from
the centre satisfies \|lx\| ≤ halfX and \|lz\| ≤ halfZ. Edges are inclusive exactly for
axis-aligned footprints (yaw 0); for a rotated footprint only up to floating-point rounding (about
1e-12 m): with centre (500, 500), halfX 1 and yaw `Math.fround(Math.PI / 4)`, the computed edge
point (500 + cos yaw, 500 + sin yaw) maps back to lx = 1.0000000000000082 and is excluded. Wire
positions sit on a 1/64 m grid and nothing relies on a rotated edge being exact.

**nav.bin** (262,144 bytes, no header): 512 × 512 bytes, row-major, one per 2 m cell. 0 walkable,
1 wade, 2 blocked; any other byte is `bad_value`. The cell of a point is
(floor(x / 2), floor(z / 2)), byte index `row * 512 + col`. A point outside 0 ≤ x, z < 1024 is blocked.

### Sampling

The contract: `nav.bin` is the **underlying classification only** (blockers, slope, water depth).
Decks are not baked into it. A deck applies exactly, per point, at sample time, as an override of
the nav byte. The M4 Blender export therefore writes terrain and blocker classification only, and
`decks.bin` carries the exact deck footprints.

- `heightAt(terrain, x, z)`: bilinear between the four surrounding samples. Positions outside the
  world clamp to the edge. A non-finite coordinate throws `bad_argument`.
- `groundY(world, x, z)`: the top of the deck containing the point (the highest if several do),
  otherwise `heightAt` (so outside the world it is the clamped edge height unless a deck footprint
  reaches there, and a non-finite coordinate throws `bad_argument`).
- `navAt(nav, x, z)`: the nav byte of the point's cell, 2 outside the world or for a non-finite
  coordinate.
- `isWalkable(world, x, z)`: false outside the world or for a non-finite coordinate. Otherwise
  walkable when the point is inside a deck footprint (exact geometry, edges included, not the 2 m
  cell) or its nav byte is not 2 (wade counts as walkable). This is the one predicate used for MOVE
  end and path samples, resynchronisation, spawn and every `wakeSpot` candidate. The validator does
  not check that its initial authority or a MOVE's start is walkable (the room supplies a walkable
  start; a validator started on a blocked point accepts a one-step move to a walkable one). A point
  beside a deck gets the nav byte of its cell, so deep water next to a jetty narrower than a cell is
  blocked only if its 2 m nav cell is blocked. Off-deck points use the 2 m cell-centre
  classification, not the exact water depth: with fixture A's stock jetty replaced by a narrower
  probe deck (centre (299, 500), half 0.5 × 15), the point (298.3, 485.5) is off the deck, 0.75 m
  deep, but classified wade. (On the stock jetty that point is on the deck, `groundY` 2.5.) Only
  deck footprints are exact.

### Building nav (`buildNav(terrain, blockers, params)`)

Each cell is classified at its centre, first match wins:

1. The centre is inside a blocker footprint (`circle` x, z, radius; or oriented `box` with
   centreX, centreZ, halfX, halfZ, yaw, same axes as decks; edges included): blocked.
2. Slope: the gradient is the central difference of `heightAt` over ±1 m in x and z at the centre;
   an angle above `maxSlopeDeg` (default 35) is blocked.
3. Water: depth = `waterLevel - heightAt(centre)` (the level is a parameter). Above `wadeDepth`
   (default 0.5 m) blocked; above 0 up to that wade; otherwise walkable.

`maxSlopeDeg` and `wadeDepth` are test knobs that may only be stricter than the plan limits: a
value above 35 or 0.5, a negative or a non-finite one throws `bad_argument`.

### Movement validation (`MoveValidator`)

A state machine per character: `new MoveValidator(world, {x, z, heading}, nowMs)` (quantised u16
steps, as on the wire) and `move({x, z, heading, state}, nowMs)`; `nowMs` is an injected monotonic
clock in milliseconds (a non-finite value throws `bad_argument`; the constructor also throws
`bad_argument` for an authority that is not integer u16 x and z with an integer heading 0 to 255). It returns one decision:

- `{kind: 'accept'}`: the authoritative position and heading become the MOVE's. The validator stores
  only x, z and heading as authority; `state` only selects the speed class of that MOVE and is owned
  by the room.
- `{kind: 'correct', x, z, heading, reason}`: send CORRECT with the authoritative position
  (`reason` is `'overdraft'` or `'blocked'`, for logs and tests).
- `{kind: 'discard'}`: ignore the MOVE (it was in flight while the client is out of sync).
- `{kind: 'kick'}`: close the socket with BYE(kicked).

The input must decode as the codec does: integer x and z in 0 to 65,535, heading 0 to 255, state a
defined motion (0 to 6); reserved bits (3 to 7) or motion 7 throw `ProtocolError` and change nothing.

| Constant           | Value                                                    |
| ------------------ | -------------------------------------------------------- |
| `BUCKET_START_M`   | 0.5 m, the bucket at construction                        |
| `BUCKET_CAP_M`     | 8 m                                                      |
| `REFILL_FACTOR`    | 1.2                                                      |
| `MOTION_SPEED_MPS` | idle 0, walk 2.5, run 5, wade 1.5, jump 5, fall 5, lie 0 |
| `PATH_SAMPLE_M`    | 1 m                                                      |
| `RESYNC_RADIUS_M`  | 1 m                                                      |
| `KICK_AFTER_MS`    | 5000                                                     |
| `MAX_REFILL_DT_MS` | 10,000, the bound on elapsed time used for a refill      |

Rules, in the order `move` applies them:

0. The MOVE is validated first (fields, motion state), so an invalid MOVE still throws
   `ProtocolError` after a kick.
1. If the client is kicked, or has been unsynchronised for at least 5000 ms (`now - desyncSince`),
   the decision is `kick` (final).
2. Refill: `bucket = min(8, bucket + 1.2 * speed(state) * dt / 1000)`, where `state` is the reported
   motion of this MOVE and `dt = min(10,000, max(0, now - lastMs))`, where `lastMs` is the latest
   timestamp seen so far (a high-water mark, set at construction and raised by every MOVE that reaches
   the refill step, of any decision except a `kick`). A timestamp earlier than it gives no refill and does not lower it. A state with speed 0
   skips the refill, so the bucket is always finite and within 0 to 8 whatever the clock does (10 s
   is above the 4.4 s a full bucket needs at the slowest class, so it never shortens a real refill).
   A MOVE in place also refills, which is how the bucket fills. A MOVE that is later discarded
   still refills and advances the baseline for the elapsed time (an out-of-radius run MOVE after
   1 s takes the bucket from 0.5 to 6.5).
3. Unsynchronised (after a CORRECT): the MOVE is accepted only if its position is within 1 m
   (inclusive) of the authoritative position, walkable (`isWalkable`) and affordable (distance ≤ the
   bucket); the bucket then drops by exactly that distance and the client is synchronised again.
   Otherwise `discard`: the authority, the bucket spending and the unsynchronised timer are unchanged
   (the refill of rule 2 still applies).
   A client standing still resynchronises with a MOVE at the corrected position (distance 0, always
   affordable).
4. Synchronised: the path is the straight segment from the authoritative position to the MOVE. The
   samples are the points 1, 2, 3 ... m along it (below its length) and always the end point; each
   must be inside the world and `isWalkable`. If any sample is blocked (`blocked`) or the path
   length exceeds the bucket (`overdraft`) the decision is `correct`, the client becomes
   unsynchronised from `now`, and the bucket is not spent. Otherwise the bucket drops by the path
   length and the MOVE is accepted.

`check(nowMs)` returns `'kick'` once the 5 s rule has fired (or fires it), so a timer can enforce it
when no MOVE arrives. The rate limits (20 MOVE/s, burst 40) belong to the server and are not part of
this validator.

### Wake spot and spawn

- `wakeSpot(world, {x, z})`: a position that is not finite or not inside the world (0 ≤ x, z < 1024) throws `bad_argument`. A walkable position is returned unchanged. Otherwise the centre
  ((col + 0.5) * 2, (row + 0.5) * 2) of the nearest cell whose centre is `isWalkable`, by distance from the
  position to the centre; ties go to the lowest row, then the lowest column. Throws `no_walkable` if
  no cell qualifies.
- `spawnPosition(world, capsule, characterId)`: a hash of the id (32-bit integer mixing, no time or
  randomness) gives an angle and a radius in [2, 4) m around the capsule. Of the 16 evenly spaced
  angles starting at that one, the first candidate is used whose raw point is inside the world (a
  point outside is skipped, never clamped), whose point snapped to the 1/64 m wire grid lies at a
  distance of 2 to 4 m (inclusive) from the capsule, and which is `isWalkable`. If none qualifies,
  `no_walkable` is thrown. `characterId` must be a non-negative safe integer.
- `worldHash(terrain, decks, nav)`: CRC-32 (IEEE 802.3, the zlib polynomial) over, for each part in
  that order, its length as u32 little-endian followed by its bytes; the result is an unsigned 32-bit
  integer.

### Test world (`createTestWorld(variant)`)

A deterministic 1024 m fixture for M2 in place of the island; the same variant always yields the
same bytes. Returns `{terrain, decks, nav, capsule, layout}` (the three file byte arrays; nav is
262,144 bytes). Water level 0. Any variant other than `'a'` or `'b'` throws `bad_argument`. Pinned
`worldHash` values: variant `a` 1959417345, variant `b` 4060547659 (they changed once, in review
round 1, when decks stopped being baked into nav).

| Feature        | Variant `a`                                 | Variant `b`                                 |
| -------------- | ------------------------------------------- | ------------------------------------------- |
| Ground height  | 2 m, flat                                   | 3 m, flat                                   |
| Water strip    | z 480 to 520, all x                         | z 560 to 600, all x                         |
| Wall (blocker) | box centre (202, 250), half 2 × 150, yaw 0  | box centre (410, 250), half 3 × 120, yaw 0  |
| Jetty (deck)   | centre (300, 492), half 2.5 × 20, top 2.5 m | centre (340, 572), half 2.5 × 20, top 3.5 m |
| Capsule        | (100, 300), blocked circle of radius 1.5    | (140, 300), blocked circle of radius 1.5    |

The strip's bed falls from the ground height by 0.5 m per metre from each edge of the strip, down to
-3 m, so a strip cell is walkable on land, wade for a short band at the waterline and blocked beyond
it. The jetty starts 8 m on land and ends 8 m before the far shore. Variant `a` and `b` differ in all
three files, so their `worldHash` values differ. The runtime world-pack mismatch test that uses this is
intended integration for M2a-3 and M2b, not shipped: the server currently supplies `worldHash` 0.
