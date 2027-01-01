# World

Status: `packages/world` holds the world clock, the binary world formats, the walking surface and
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

The walking surface is one shared function, `groundY(x, z)`, used by client and server, so no
message ever carries a height.

## World code (`packages/world`)

Pure and deterministic. It runs unchanged in Node and in browsers: no `node:` imports, no `Buffer`,
only `Uint8Array` and `DataView`. It depends only on `@stansworld/protocol` (motion states,
`quantise` / `dequantise`, `WORLD_SIZE_M`, `ProtocolError`). All numbers are metres; x and z are the
ground axes and y is up.

### Errors

Malformed binary data and invalid arguments throw one typed error, `WorldError`, with a `code`:
`bad_length` (truncated or extra bytes), `bad_magic` (wrong magic or version), `bad_value` (a value
outside its range, a reserved field that is not zero), `bad_argument` (not a `Uint8Array`, a
non-finite position or time, an invalid id) and `no_walkable` (nothing walkable to wake or spawn
on). The one exception is a MOVE given to the validator: a bad field or a reserved or undefined
state throws the protocol's `ProtocolError`, with the codes the codec uses (`bad_value`,
`reserved_state`).

### Binary formats (all little-endian)

Parsers are strict: exact length, exact magic, value ranges; trailing bytes are an error. Parsers
copy their input (a Node `Buffer` view is never kept). Writers validate the same rules, so
`write(parse(bytes))` equals `bytes` for every input a parser accepts. Floats are f32, so a value
read back is the f32-rounded one.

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
the centre satisfies \|lx\| ≤ halfX and \|lz\| ≤ halfZ (edges included).

**nav.bin** (262,144 bytes, no header): 512 × 512 bytes, row-major, one per 2 m cell. 0 walkable,
1 wade, 2 blocked; any other byte is `bad_value`. The cell of a point is
(floor(x / 2), floor(z / 2)), byte index `row * 512 + col`. A point outside 0 ≤ x, z < 1024 is blocked.

### Sampling

- `heightAt(terrain, x, z)`: bilinear between the four surrounding samples. Positions outside the
  world clamp to the edge. A non-finite coordinate throws `bad_argument`.
- `groundY(world, x, z)`: the top of the deck containing the point (the highest if several do),
  otherwise `heightAt`.
- `navAt(nav, x, z)`: the nav byte of the point's cell, 2 outside the world or for a non-finite
  coordinate.
- `isWalkable(world, x, z)`: false outside the world or for a non-finite coordinate. Then the **deck
  rule**: a point inside a deck footprint (exact geometry, not the cell) is walkable whatever the nav
  byte says. Otherwise it is walkable unless its nav byte is 2 (wade counts as walkable).

The deck rule resolves the 2 m sampling boundary: nav cells are classified by their centre, so a
point on a deck whose cell centre is off the deck is walkable (deck first), and a point just off the
deck whose cell centre is on it is walkable through the nav byte, where `groundY` is the terrain
height (the documented artefact of 2 m cells: it stays inside the one 2 m cell).

### Building nav (`buildNav(terrain, decks, blockers, params)`)

Each cell is classified at its centre, first match wins:

1. The centre is on a deck: walkable (a deck overrides blockers, slope and water).
2. The centre is inside a blocker footprint (`circle` x, z, radius; or oriented `box` with
   centreX, centreZ, halfX, halfZ, yaw, same axes as decks; edges included): blocked.
3. Slope: the gradient is the central difference of `heightAt` over ±1 m in x and z at the centre;
   an angle above `maxSlopeDeg` (default 35) is blocked.
4. Water: depth = `waterLevel - heightAt(centre)` (the level is a parameter). Above `wadeDepth`
   (default 0.5 m) blocked; above 0 up to that wade; otherwise walkable.

### Movement validation (`MoveValidator`)

A state machine per character: `new MoveValidator(world, {x, z, heading}, nowMs)` (quantised u16
steps, as on the wire) and `move({x, z, heading, state}, nowMs)`; `nowMs` is an injected monotonic
clock in milliseconds (a value that runs backwards counts as no time passing; a non-finite value
throws `bad_argument`). It returns one decision:

- `{kind: 'accept'}`: the authoritative position, heading and state become the MOVE's.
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

Rules, in the order `move` applies them:

1. If the client is kicked, or has been unsynchronised for at least 5000 ms (`now - desyncSince`),
   the decision is `kick` (final).
2. Refill: `bucket = min(8, bucket + 1.2 * speed(state) * dt / 1000)`, where `state` is the reported
   motion of this MOVE and `dt` is the time since the previous MOVE of any decision (a MOVE in place
   also refills, which is how the bucket fills).
3. Unsynchronised (after a CORRECT): the MOVE is accepted only if its position is within 1 m
   (inclusive) of the authoritative position and walkable; the bucket then drops by that distance
   (not below 0) and the client is synchronised again. Otherwise `discard`. A client standing still
   resynchronises with a MOVE at the corrected position (distance 0).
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

- `wakeSpot(world, {x, z})`: a walkable position is returned unchanged. Otherwise the centre
  ((col + 0.5) * 2, (row + 0.5) * 2) of the nearest cell whose centre is `isWalkable`, by distance from the
  position to the centre; ties go to the lowest row, then the lowest column. Throws `no_walkable` if
  no cell qualifies.
- `spawnPosition(world, capsule, characterId)`: a hash of the id (32-bit integer mixing, no time or
  randomness) gives an angle and a radius in [2, 4) m around the capsule; the point is snapped to the 1/64 m wire grid (so
  its distance is within 0.03 m of the ring). If it is not walkable the next of 16 evenly spaced
  angles is tried; if none is, `no_walkable` is thrown. `characterId` must be a non-negative safe
  integer.
- `worldHash(terrain, decks, nav)`: CRC-32 (IEEE 802.3, the zlib polynomial) over, for each part in
  that order, its length as u32 little-endian followed by its bytes; the result is an unsigned 32-bit
  integer.

### Test world (`createTestWorld(variant)`)

A deterministic 1024 m fixture for M2 in place of the island; the same variant always yields the
same bytes. Returns `{terrain, decks, nav, capsule, layout}` (the three file byte arrays; nav is
262,144 bytes). Water level 0.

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
three files, so their `worldHash` values differ (used for the world-pack mismatch test).
