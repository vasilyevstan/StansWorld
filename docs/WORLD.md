# World

Status: the world clock constants and `worldSeconds` exist in `packages/world`. Terrain, biomes,
seasons and weather arrive in M1 to M4.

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
