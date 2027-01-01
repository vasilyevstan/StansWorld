# StansWorld

A small, cozy, persistent multiplayer 3D world that runs in the browser. Create a named character,
choose its colours, haircut and clothes, and explore one shared island — beaches, meadows, forests,
swamps, ponds and mountains — that lives by its own clock: day and night, seasons and weather.
Walk away and your character falls asleep where it stands (the small cosmonaut shows "SLEEPING" on
its helmet); come back and carry on. A character that nobody wakes for 7 days is deleted.

Everything you see is designed in Blender by scripts, and the real-time protocol is binary and tiny:
an idle player costs well under a byte per second.

> **Status: M0, bootstrap.** The repository, toolchain, CI and a server and web skeleton are in
> place. The world, characters and multiplayer arrive milestone by milestone (see the roadmap).
> There is no playable game yet.

## Run it locally

Requires Node 24.13 or newer. Everything runs on your machine; nothing is deployed.

```sh
npm ci        # if your global npm cache has permission problems: npm ci --cache .npm-cache
npm run dev   # server on http://127.0.0.1:3400, web on http://127.0.0.1:5400
```

Open http://127.0.0.1:5400. For now the page shows the server status, which proves that the web dev
server reaches the game server through its `/api` proxy.

Settings live in `.env` (copy `.env.example`): `HOST`, `PORT` and `WEB_PORT`. Everything listens on
loopback only. Setting `HOST=0.0.0.0` opts in to LAN play.

Planned controls: WASD to walk, Shift to run, Space to jump, C for the wardrobe, Esc for the menu.

## Checks

| Command                                 | What it runs                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| `npm run check`                         | lint, format check, typecheck and build, unit tests, integration tests         |
| `npm run test:e2e`                      | Playwright smoke test in Chromium (run `npx playwright install chromium` once) |
| `npm run format`                        | Prettier, writing changes                                                      |
| `npm test` / `npm run test:integration` | unit tests only / integration tests only                                       |

CI runs `npm run check` and the e2e smoke test on every push to `main` and every pull request.

## Layout

| Path                  | Role                                                                    |
| --------------------- | ----------------------------------------------------------------------- |
| `apps/web`            | Browser client (Vite and TypeScript; Three.js from M1)                  |
| `apps/server`         | Local Node server (HTTP now; WebSocket rooms and SQLite from M2)        |
| `packages/protocol`   | Binary wire format and constants shared by client and server            |
| `packages/world`      | Deterministic world rules: clock, seasons, weather, terrain, navigation |
| `packages/characters` | Character names, catalogue and appearance code                          |
| `tests/`              | Integration tests (real server) and Playwright e2e tests                |
| `docs/`               | Architecture, protocol, world, characters, art pipeline and budgets     |

## Roadmap

| Milestone | Goal                                                                                |
| --------- | ----------------------------------------------------------------------------------- |
| M0        | Bootstrap: repository, toolchain, CI, skeleton (this state)                         |
| M1        | Blender pipeline and one finished small cosmonaut, plus a 128 m slice of the island |
| M2        | Protocol and multiplayer core: rooms, sleeping characters, persistence, bots        |
| M3        | Title screen showing the whole island, character creator and wardrobe               |
| M4        | The living island: all biomes, day and night, seasons, weather, ambient life        |
| M5        | The full character catalogue: nine archetypes, each in a male and a female body     |
| M6        | Hardening and the first local release                                               |

## Data lifetime

From M2 on, characters are stored in a local SQLite file under `data/` (git-ignored); deleting
`data/` resets the world. A sleeping character that nobody wakes for 7 days is permanently deleted.
The clock is wall-clock time, so it keeps running while the server is off: if you leave the server
off for a week, the characters are gone when it next starts.

## Licence

MIT, see [LICENSE](LICENSE).
