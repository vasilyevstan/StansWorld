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

### Character runtime chunk (M1d-c1), gzip bytes

Printed by `npx vitest run apps/web/src/config/bundle.test.ts` (the "fits the size budget" test
logs them). The runtime chunk is the one that holds `STANSWORLD_tint_mask`; its limit in
`character-runtime/budget.ts` is the measured size plus a quarter (78 KB).

| File                                                              | gzip    |
| ----------------------------------------------------------------- | ------- |
| entry (`index-*.js`)                                              | 20,710  |
| scene (`render-*.js`, Three.js)                                   | 154,472 |
| character runtime (`character-runtime-*.js`, loaders and Meshopt) | 63,865  |
| `decoders/basis/basis_transcoder.js`                              | 15,169  |
| `decoders/basis/basis_transcoder.wasm`                            | 247,619 |

The runtime chunk and both decoder files are fetched when the first pack loads, never before.
Texture residency is counted by the runtime's ledger (`renderer.info` cannot see compressed sizes)
and judged against the tier cap above; a total over the cap shows an alert and stops drawing.
