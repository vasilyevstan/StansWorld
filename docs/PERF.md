# Performance budgets

Provisional until M1 and M4 measure them. The High tier is the reference; Medium lowers ground
cover density, level-of-detail bias and shadow size, and skips the top texture mip.

## Transfer (cumulative from an empty cache, real response bytes)

| Point                     | Cap     |
| ------------------------- | ------- |
| Title screen, interactive | ≤ 5 MB  |
| First in-world frame      | ≤ 20 MB |
| Full cold-cache download  | ≤ 80 MB |
| Any single asset file     | ≤ 6 MB  |
| Runtime assets committed  | ≤ 80 MB |

## Rendering

| Measure                              | High tier                  | Medium tier |
| ------------------------------------ | -------------------------- | ----------- |
| Submitted triangles (`spawn-budget`) | ≤ 1.2 M                    | ≤ 600 K     |
| Draw calls, main pass and shadows    | ≤ 350                      | ≤ 250       |
| GPU texture residency                | ≤ 300 MiB                  | ≤ 160 MiB   |
| Frame time, p95                      | ≤ 16.67 ms at 2560 by 1440 | recorded    |

## Network and server

See [PROTOCOL.md](PROTOCOL.md) for the bandwidth budgets. Server tick p99 is at most 5 ms with 100
bots.

## Measurements

Recorded here with browser, GPU, tier, render scale and median and p95 frame times as each
milestone measures them.
