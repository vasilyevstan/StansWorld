# Architecture

StansWorld is an npm-workspaces monorepo: a Vite and TypeScript browser client, a small Node
server, and shared packages that both import, so client and server can never disagree about the
rules.

## Layout

| Path                  | Role                                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `apps/web`            | Browser client. Three.js from M1, React only for UI overlays from M3. The dev server proxies `/api` and `/ws`. |
| `apps/server`         | Local Node server: `node:http` JSON API today; `ws` rooms and `node:sqlite` persistence from M2.               |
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
- **One injected seam.** Only the `Clock` is an interface, so tests control time. Room logic stays
  in plain modules separate from `ws` and SQLite, so a later deployment adds an adapter instead of
  a redesign. Tests use the real `ws` and a temporary SQLite file, not fakes.
- **Local first.** Nothing here deploys anywhere. Hosting is a later decision.

## Toolchain

TypeScript is pinned to 6.0.3 because typescript-eslint 8.79 refuses TypeScript 7. Vite 8, Vitest
5, ESLint 10, Prettier and Playwright are on their latest majors. The server runs from source with
`tsx`; its "build" is `tsc --noEmit`. Persistence uses only the built-in `node:sqlite`.
