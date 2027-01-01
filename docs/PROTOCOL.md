# Protocol

Status: the constants, position quantisation and interest-cell helpers exist in
`packages/protocol`. The message set, session rules and bandwidth gates are written here as M2
implements and tests them.

## Principles

1. Send nothing when nothing changes. Sleepers and unchanged states cost 0 bytes per second.
2. Derive, don't send: time, weather, seasons, ambient life and terrain height cost nothing.
3. Quantise: x and z are u16, heading is u8.
4. Client-authoritative movement, server-validated. There is no combat, so trust-but-verify is cheap.
5. One binary frame per client per tick, little-endian, varint ids. No JSON, no compression.
6. Cache profiles (name and appearance) by character id and revision.
7. Strict, versioned decoding: malformed input closes the connection. Reserved values stay zero.

## Implemented now

- `PROTOCOL_VERSION = 1`.
- **Positions.** x and z are u16 steps of 1/64 m (1.5625 cm) over the 1,024 m island. Values clamp
  at the ends; the interior error is at most 0.78 cm. See `quantise` and `dequantise`.
- **Interest cells.** The island is a 16 by 16 grid of 64 m cells, so a cell is one byte:
  `cellIndex(x, z) = (x >> 12) | ((z >> 12) << 4)` on quantised coordinates.

## Targets for M2

| Case                            | Budget     |
| ------------------------------- | ---------- |
| One movement update             | 7 bytes    |
| Idle awake player, upstream     | ≤ 1 B/s    |
| Idle awake player, downstream   | ≤ 0.5 B/s  |
| Moving, upstream                | ≤ 200 B/s  |
| 20 visible movers, downstream   | ≤ 2.0 KB/s |
| Join with 300 sleepers in range | ≤ 10 KB    |
| Server tick, 100 bots           | p99 ≤ 5 ms |
