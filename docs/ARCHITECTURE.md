# Architecture

StansWorld is an npm-workspaces monorepo: a Vite and TypeScript browser client, a small Node
server, and shared packages that both import, so client and server can never disagree about the
rules.

## Layout

| Path                  | Role                                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `apps/web`            | Browser client. Three.js from M1, React only for UI overlays from M3. The dev server proxies `/api` and `/ws`. |
| `apps/server`         | Local Node server: `node:http` JSON API and `node:sqlite` persistence; `ws` rooms come next in M2.             |
| `packages/protocol`   | Binary wire format, opcodes and constants. No dependencies.                                                    |
| `packages/world`      | Deterministic shared rules: clock, seasons, weather, terrain height, navigation, movement validation.          |
| `packages/characters` | Name rules today; catalogue, appearance code and validator from M2.                                            |
| `tests/`              | `integration` (real server over real HTTP and, from M2, WebSocket) and `e2e` (Playwright).                     |
| `assets/blender/`     | Blender build scripts, from M1. Scripts are the source of truth for every visible asset.                       |
| `tools/`              | Bots, asset optimisation and budget checks, from M1 and M2.                                                    |

## Request flow

```
Browser ──► Vite dev server :5400 ──/api, /ws──► Node server :3400 (loopback)
   ▲                                                │
   └───────── WebSocket frames (from M2) ◄──────────┘
```

The browser only ever talks to the web port, so the identity cookie is same-origin and the server
can stay on loopback. `HOST=0.0.0.0` opens both to the LAN.

## Principles

- **Derive instead of send.** Time, seasons, weather, ambient life and terrain height are computed
  from the shared clock and seed on both sides and cost no bandwidth.
- **Server-authoritative sessions.** The server decides who is awake, asleep, expired or busy. The
  client only reports movement, which the server validates.
- **Shared deterministic packages.** `protocol`, `world` and `characters` are imported by both
  sides. Golden tests run the same values in Node and in Chromium.
- **Injected time.** The `Clock` interface is the only time source, so tests control time (the purge
  job also takes an injectable scheduler, and `createApp` takes its dependencies as arguments). Room logic stays
  in plain modules separate from `ws` and SQLite, so a later deployment adds an adapter instead of
  a redesign. Tests use the real `ws` and a temporary SQLite file, not fakes.
- **Local first.** Nothing here deploys anywhere. Hosting is a later decision.

## Server modules (`apps/server/src`)

| Module               | Role                                                                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clock.ts`           | `Clock { now() }` (wall-clock ms), the system clock and a controllable `TestClock`. The only time source.                                                                                                                                                 |
| `config.ts`          | Environment: `HOST`, `PORT`, `WEB_PORT`, `PUBLIC_APP_URL`, `INACTIVE_TTL_MS`. Bad values stop startup.                                                                                                                                                    |
| `store/`             | `node:sqlite` (`DatabaseSync`, WAL). Migrations by `PRAGMA user_version` with a file copy before each (after a WAL checkpoint; a blocked checkpoint aborts the migration). Players, characters, thumbs, meta; sleep, wake, checkpoint and crash recovery. |
| `expiry.ts`          | `isExpired(now, lastActiveAt, ttlMs)` and the purge (boot and hourly, injectable scheduler).                                                                                                                                                              |
| `identity.ts`        | Anonymous identity cookie (hash-only storage) and the shared Origin allow-list check.                                                                                                                                                                     |
| `rateLimit.ts`       | Token buckets on the `Clock`: character creation, appearance and rename, shared per player.                                                                                                                                                               |
| `api/`               | Plain `node:http` routes: `/api/me`, `/api/characters`, `/api/characters/:id`, `/thumb`.                                                                                                                                                                  |
| `app.ts`, `index.ts` | `createApp(deps)` takes every dependency; `index.ts` composes the real ones.                                                                                                                                                                              |

Rules the modules enforce:

- **One expiry rule.** `isExpired` is the only place that compares `now - last_active_at` with the
  TTL; the purge, the roster and the wake path all call it. Asleep characters only: an awake one is
  never expired. The TTL counts wall-clock time, including time the server was off.
- **Every HTTP write** checks Origin, then identity (401). What follows depends on the operation:
  - `POST /api/characters`: name rules and the appearance validator (422), then the create throttle
    (429).
  - `PATCH /api/characters/:id`: ownership (a foreign, unknown or expired id answers 404, so
    existence is not leaked), asleep (409 when awake), name rules and appearance validator (422),
    then, for a name or look that actually changes, the rename and appearance throttles (429). The
    ownership, expiry and asleep checks run once before the body is read and again on a fresh row
    after it, in the same synchronous block as the write, so an expiry or wake during the upload is
    seen.
  - `DELETE /api/characters/:id`: ownership (404) and asleep (409 when awake). No body, no
    throttle.
  - `PUT /api/characters/:id/thumb`: ownership and expiry (404, re-checked after the body), media
    type, the 4 KB size cap and the WebP magic bytes. Unthrottled, and it does not require the
    character to be asleep.
  - `GET /api/me` and `GET .../thumb` need no Origin; the thumbnail is owner-only (404 otherwise).

  A refused write saves nothing and does not bump `revision`.

- **Database files stay out of the dev server.** Setting `server.fs.deny` replaces Vite's defaults,
  so `apps/web/vite.config.ts` repeats the full Vite 8.4.6 default list (`.env`, `.env.*`,
  `*.{crt,pem,key,p12,pfx,cer,der}`, `.npmrc`, `.yarnrc.yml`, `**/.git/**`) and adds `**/data/**`
  and `**/*.sqlite*`. The database, its `-wal`/`-shm` files and the migration backups therefore
  cannot be fetched through `/@fs/` (for example in LAN mode). `tests/integration/vite-fs-deny.test.ts`
  probes a real dev server and fails if a default of the installed Vite is missing from the list.
- **`revision`** grows in the same transaction as an accepted name or look change, and only when the
  value actually changes. A new look drops the stored thumbnail, which shows the look only.
- The WebSocket layer (M2a-3) reuses `Clock`, `Limiters`, the Origin check, and the store's
  `wakeCharacter`, `sleepCharacter` and `checkpointAwake`; the in-memory sleeper cell index lives
  there, not in the store.

## Toolchain

TypeScript is pinned to 6.0.3 because typescript-eslint 8.79 refuses TypeScript 7. Vite 8, Vitest
5, ESLint 10, Prettier and Playwright are on their latest majors. The server runs from source with
`tsx`; its "build" is `tsc --noEmit`. Persistence uses only the built-in `node:sqlite`.
