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
- **Injected time.** The `Clock` interface is the clock seam: `now()` is wall-clock time for
  `last_active_at` and the TTL, `monotonic()` is for validators, limiters and the room's timers. Tests
  control both (the purge job also takes an injectable scheduler, and `createApp` takes its
  dependencies as arguments). Room logic stays in plain modules separate from `ws` and SQLite,
  so a later deployment adds an adapter instead of a redesign. Tests use the real `ws` and a
  temporary SQLite file, not fakes.
- **Local first.** Nothing here deploys anywhere. Hosting is a later decision.

## Client character runtime (`apps/web/src/render/character-runtime`)

Loaded as its own chunk by `scene.loadCharacterRuntime()` at the first pack, so the title and the
scene cost none of it. It loads a pack (glTF with Meshopt geometry and KTX2 textures, decoders from
`decoders/basis/`, copied by `vite-plugin-decoders.ts`), checks it against a plan (`plan.ts`: bands,
one skin per band, material classes, the `STANSWORLD_tint_mask` material extension), and makes
skinned instances that play clips. One instance is one draw call per material class
(`merge.ts`, merged geometry cached by asset, band and part selection). Textures are fetched once per
URL however many packs use them; the ledger (`ledger.ts`) counts their GPU bytes per format and the
tier verdict (`tier.ts`) stops the scene with an alert when the total is over the cap. Skinned meshes
are not frustum-culled by default, because Three.js takes their bounds from the first pose drawn.
The test hooks (`hooks.ts`, `window.__stansworld.characters`) exist in development builds only.

The sleeping band (`sleepBandLayer.ts`, geometry and mask in `packages/characters/src/sleepBand.ts`) is a
separate layer, not part of an instance: one shared mask and material and one `InstancedMesh` per copy for all
sleepers of a headwear, +1 draw call per copy, no shadow, about 1.4 kB gzip of layer code and 27.6 kB of mask. It is
not wired into the game scene yet (M2b-2), so the production chunks do not contain it; its render probe
(`bandProbe.ts`, hook `renderBand`) is development-only.

Lifecycle guarantees: a spawn owns its pack holder until the instance exists, then the instance
does, and the holder goes back exactly once. `dispose()` (runtime, instance, asset, texture lease
and pool) is idempotent from its first instruction, so a listener that disposes again gets the same
promise, and total: every step and item runs, and the first error is rethrown as the same object.
A throwing or re-entering `childadded`/`childremoved` or texture `dispose` listener cannot leave a
holder, texture hold, ghost mesh or invisible band behind (`setBand` always finishes, then rethrows).
Two hand-offs are left unguarded on purpose: `hooks.ts` `disposeAll` and the error of the teardown
after a failed build in the instance constructor. Unsupported: a listener on an instance's own root
that calls `setBand` on that same instance during its swap (both bands stay drawn).
Nothing is attached to an instance after its `dispose()` was called. Every `dispose()` (runtime,
instance, asset, lease, pool) is idempotent and total.

## Server modules (`apps/server/src`)

| Module               | Role                                                                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clock.ts`           | `Clock { now(); monotonic() }` (wall-clock ms and monotonic ms), the system clock and a controllable `TestClock`. The clock seam.                                                                                                                         |
| `config.ts`          | Environment: `HOST`, `PORT`, `WEB_PORT`, `PUBLIC_APP_URL`, `INACTIVE_TTL_MS`, `MAX_AWAKE` (1 to 255, default 32). Bad values stop startup.                                                                                                                |
| `store/`             | `node:sqlite` (`DatabaseSync`, WAL). Migrations by `PRAGMA user_version` with a file copy before each (after a WAL checkpoint; a blocked checkpoint aborts the migration). Players, characters, thumbs, meta; sleep, wake, checkpoint and crash recovery. |
| `expiry.ts`          | `isExpired(now, lastActiveAt, ttlMs)` and the purge (boot and hourly, injectable scheduler).                                                                                                                                                              |
| `identity.ts`        | Anonymous identity cookie (hash-only storage) and the shared Origin allow-list check.                                                                                                                                                                     |
| `rateLimit.ts`       | Token buckets on a time the caller supplies (no clock inside): creation (wall), appearance and rename (monotonic), shared per player.                                                                                                                     |
| `api/`               | Plain `node:http` routes: `/api/me`, `/api/characters`, `/api/characters/:id`, `/thumb`.                                                                                                                                                                  |
| `room/`              | The WorldRoom lifecycle, pure (no `ws`, no timers): see "The room" below.                                                                                                                                                                                 |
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

### The room (`room/`)

`Room` owns the slots (lowest free slot first; a `Map` by character id and by player), the awake
characters, a `MoveValidator` per session and the checkpoint. It is driven only by calls:
`connect(playerId, sink) -> Session`, `session.receive(frame)`, `session.disconnected()`,
`room.advance(monotonicMs)` and `room.shutdown()`. The net layer (`apps/server/src/net/`, M2a-3c) owns the sockets and
timers: it calls `advance` every tick (10 Hz) and `disconnected()` for a socket that has sent no binary frame for 45 s (`>=`, checked on the tick). A `Sink` is
`{ send(frame), close() }`; a sink that throws on `send` is treated as a disconnect.

- **Session outbox.** Every reply is a typed message queued on the session and encoded with the real
  codec when flushed (after each `receive` and at the end of `advance`), and the room hands each
  flush to the sink as one frame. The net layer (3c) does not change the handlers: its sink only
  collects those frames, and at each tick joins them into one WebSocket frame (see "The net layer").
- **`advance(now)` order** (fixed): HELLO deadline (5 s), desync kick (5 s), idle and grace sleep
  (120 s, 15 s), checkpoint (5 s). Every boundary is `>=`. A value lower than an earlier one is
  clamped to it (high-water mark); invalid samples throw `ClockError` before any mutation (see the clock policy in PROTOCOL.md).
- **Commit, then notify.** Transitions change all room and database state first; `Session.deliver`
  (one flush step after every operation) is the only place a sink is called. Every public call takes
  ONE validated clock sample at ingress (a bad clock throws `ClockError` to the caller before
  anything is queued); a call made while a flush runs goes to a single FIFO queue and runs after it,
  so transitions never nest. The chain cap (`MAX_CHAINED_OPERATIONS`, 1,000) is checked before an
  operation, never between it and its flush. A terminal session leaves every registry in the flush
  step that delivers its last output; after `shutdown()` all registries are empty, except a dead handle that the 100-pass settle bound
  left pending, which the next operation's flush closes. The queue is never cleared with a live job
  in it: at the cap the rest goes through ONE `disposeQueue()` pass (each dropped connect becomes a
  terminal session whose sink is closed once) and nothing joins the queue while it runs. A connect
  made by a close callback during disposal returns a dead handle at once (terminal, no clock
  sample); any other call made then (`handleFrame`, `advance`, `handleDisconnected`, `forget`,
  `shutdown`) is validated but dropped with the rest of the chain, and the outermost call still
  throws `RoomError('reentry_limit')`. `deliverAll` isolates encoder faults per session: the first
  is rethrown after the drain, later ones are logged; the first programming error wins over the
  operation's own error and the cap, and `draining` always resets. A handle this room did not issue
  is ignored without a clock sample (ownership is checked first: the state of a foreign handle is
  never read). The room runs user code (sinks, listener hooks, the logger) in exactly three states:
  inside the drain loop (calls queue FIFO), inside the disposal pass (calls are validated, then
  dropped), or once the room is quiet (not draining, queue empty: a call is an ordinary new
  operation); the message about a second fault while disposing is built and logged in the third
  state: the thrown value is kept raw until the room is quiet, so printing it (its `toString` is user code) is an ordinary new operation's business too. Every other diagnostic that prints a user value (a hook or queued-operation failure, a fault while delivering) is built in the drain loop or a disposal pass; the chain-cap log and the late-fault log run in a quiet room; a value checked at ingress (clock reading, arguments) is printed in the caller's state, before anything is queued.
  Public surface of `Room`: the readonly fields and getters (`pendingOperations` is the queue length, zero whenever the room is quiet),
  `slotOccupant`, `spawnFor`, `connect`, `handleFrame` and `handleDisconnected` (issued handles only),
  `advance`, `shutdown`, `forget`, `refreshSleeper`. The helpers the message handlers need (`bye`, `addAwake`, `sleep`,
  `markActive`, `sleepIfDue`, the operation's `mono` and `wall`) are not members of the class: the
  constructor builds a private, frozen `RoomCore` object of closures and hands that to the
  handlers, so a foreign session cannot be terminalised through them. Listener hooks (the fixed list `onAttach`, `onMove`,
  `onSleep`, `onProfile`, `onForget`) and the logger are wrapped: an observer error is logged
  (`describeError`, the one safe printer used for every message the room builds: a value that cannot be printed gets a fixed text) and swallowed and never
  skips a flush; an error of the outermost operation itself, including a store write error, still
  reaches its caller. A due deadline is applied before a frame is decoded.
  3b attaches in `RoomListener`, which runs before delivery.
- **Atomic wake and composition.** `store.wakeAtomic` retires the grace character and wakes the target in
  one transaction; room maps change only after commit. `compose.ts` builds store, one shared `Limiters`,
  app and room; `index.ts` only listens and handles signals.
- **Sleepers and cells (3b-1).** `room/aoi.ts` (cell maths), `room/sleepers.ts` (the sleeper cell
  index) and `room/interest.ts` (per-session subscriptions) are pure: no sockets, timers or wall
  clock; the room hands them its samples. The index is built at boot from `store.listAsleep()`
  (expired rows skipped) and is kept current by the room's own listener hooks, which run before the
  user's listener (each guarded like any hook): `onAttach` (a wake removes the sleeper, FORGET woke;
  then the 5x5 subscription, 9 to 25 CELLs queued right after WELCOME), `onMove` (a border crossing
  adds the new cells; a cell is dropped, CELL_DROP, only beyond 7x7), `onSleep` (the new sleeper is
  added) and `onForget` (FORGET, removed from the index). `room.refreshSleeper(id)` re-reads one row
  from the store (created, renamed, re-looked, deleted): a missing row is FORGET deleted, an awake
  one FORGET woke, anything else is upserted. An expired row is never announced by a refresh (only
  the purge sends FORGET expired): a session that lists it keeps it, nobody new is told about it.
  The HTTP API calls it (3c) after every successful POST, PATCH and DELETE of a character. A CELL that
  replaces a known cell is sent only from `advance`, at most once per 10 s per cell per session and
  only if its content changed; FORGET is immediate, only for ids the client was told about, and one
  per session even if the sleeper is held in two cells. A
  cell lists at most 48 sleepers: the viewer's own first, then ascending id, plus an overflow count.
  A replacement CELL keeps an entry the session already knows even after it expires, until the purge
  sends FORGET(expired): the session's knowledge of an expired sleeper ends only at a FORGET (purge,
  woke, deleted) or at the CELL_DROP of the cell that lists it, never because the sleeper moved. The
  last records sent per cell (id, x, z, heading, revision) are the snapshot: a replacement CELL
  reserves first every snapshot record whose sleeper is expired and not yet forgotten, using the
  current row where the sleeper still stands in that cell and is encodable, and the record as last
  sent where it moved or its row can no longer be encoded (it was encodable when sent)
  (stale for at most the rest of the purge interval). Those entries take their slots first (ranking
  never evicts them), the free slots go to the rest (own, then id) and what does not fit counts as
  overflow. The purge clears the sleeper from every snapshot and queues one FORGET per session.
  Expired sleepers are never admitted to a first listing or a new subscription, and an expired row
  nobody knows is not indexed by a refresh (a later wall-clock rollback does not bring it back until
  it is refreshed or the server restarts). A row whose id or revision is not an
  integer in 0..2^28-1 cannot be encoded: it is left out of every CELL (not counted as overflow)
  and logged once per id, so one bad row never breaks a neighbour's join. `room.forget` takes an id
  above 2^28-1 out of the interest index without any message or listener call, logs the skip once
  per id inside the purge operation (so anything the logger calls queues behind the purge) and
  still processes the rest of the batch. The API does not stop such
  values, it only makes them impractical: creation is limited to 1 per minute sustained and
  appearance edits to 4 per second, so one character needs about 2 years of continuous editing
  (2^28 / 4 per s = 67 million s) to reach a revision past the limit; rename alone is 1 per 10 s.
- **Presence (3b-2).** Awake players see each other through `room/presence.ts`, wired between the
  room's own hooks and the user's listener (own, presence, user), so what a throwing listener
  sees is already queued. ENTER goes both ways when two awake players come within 2
  cells (5x5) of each other (on wake, and on a cell change), in ascending slot order, after the
  WELCOME and CELLs of that operation. LEAVE(0, aoi) is sent only for leaving the area: beyond 3
  cells, never for a disconnect. A disconnect keeps the player in the world for the grace period;
  when it ends SLEEP is queued for every viewer that knows the slot (with its last position), and
  only after that is the slot freed, so a reused slot always shows SLEEP, then ENTER. A takeover
  resets what that socket knows and resends ENTER to it alone. UPDATE is sent only from `advance`,
  one frame per viewer per tick with every mover whose x, z, heading or state changed (latest
  state, ascending slot), stamped with the wall-clock tick modulo 256; nothing is sent when nothing
  changed. A mover with no accepted MOVE for 500 ms (a repeat of the last MOVE counts, but is not
  activity for the 120 s clock or the public `onMove` hook) is shown with state 0 (idle) once, and
  the next accepted MOVE shows its motion again; the movement validator is never touched. WELCOME
  starts a session: the client discards every cell and player it knew and rebuilds from the resend.
  A takeover's or RESUME's AOI is fresh, as it is for sleepers: a peer that the old socket kept only
  by the 2/3-cell hysteresis is not replayed to the new socket and appears when it comes within 2
  cells; LEAVE, UPDATE and SLEEP never reach a socket that was not sent the ENTER. A row whose id or
  revision cannot be encoded is never announced (logged once per id). For attach and sleep the hook
  order is own (interest), presence, user; the ATTACH order is observable and pinned by a test
  (WELCOME, then CELLs, then ENTERs). For an accepted MOVE presence runs first
  (`RoomCore.moveAccepted`, every accepted MOVE), then the room's own interest hook, then the
  user's `onMove` (changed MOVEs only). On the normal path no record's meaning depends on the order
  of a MOVE's records (the mover now receives ENTER before the CELLs instead of after them); with a
  fault in one hook a logger can see the difference (it sees what is queued when the failing hook
  logs). A throwing listener cannot change what is delivered. Only for the SLEEP hooks does the
  order differ solely in what a logger sees of a queue at the instant a failing hook logs (the
  room's own hook logs before presence has queued its SLEEP); ordinary sleep delivery is unchanged.
  Tick framing, backpressure and the 256 KiB rule are the net layer (3c, below).
- **Numbers.** The idle cadence (46 B up / 13 B down per 110 s) is computed framing, not measured
  WebSocket traffic; the bandwidth, sleeper and tick budgets are 3b-3d targets.
- **Sleep order** (commit, then notify). Save position and `last_active_at`, state asleep; queue SLEEP
  for viewers via `RoomListener.onSleep` (the slot is still held); mark the client's session
  terminal with its BYE; free the slot; update the maps. Only then does the flush deliver BYE and
  close the sink.
- **Seams for 3b.** `RoomListener` (`onAttach`, `onMove`, `onSleep`, `onProfile`, `onForget`) is
  where AOI cells, ENTER/LEAVE/UPDATE/SLEEP/FORGET and the viewer profile cache attach without
  touching the handlers; `room.forget(ids)` is the purge hook (awake ids are ignored);
  `spawnFor(id)` feeds `createApp`'s spawn provider; `worldHash` comes from the room's world.
  `PROFILE_REQ` is answered for the requester's own characters and for characters the session was
  told about (`RoomCore.knows`: presence `known` or a listed CELL record); rows the wire cannot
  carry are built by `createProfileBuilder` (trial encoding, logged once, never thrown), so an
  unencodable revision is saved but neither echoed nor pushed. The PROFILE push to viewers goes
  through `RoomCore.viewersOf` (awake edits) and `Interest.changed` (listed sleepers, once per
  revision because the index is already current on the second refresh).
- **Sharing with HTTP.** The room and the API take the same `Limiters`, so the appearance (4/s) and
  rename (1 per 10 s) buckets are one budget per player. An awake character cannot be edited or
  deleted over HTTP (409).

## The net layer

`apps/server/src/net/` is plain `ws` on the HTTP server `compose` builds (`noServer`, path `/ws`).

- **Upgrade.** Refused before any WebSocket, with no socket created: 400 for an unparseable target, 503 once `stop()` ran, 404 for
  another path, 403 for an Origin outside `allowedOrigins` (a missing one too), 401 for a cookie
  that is absent, malformed or unknown (identity.ts; there is no `?player=`). On accept:
  `room.connect(playerId, sink)`. Faults are contained: a throwing player lookup answers 500 (before
  the 101); a throwing `room.connect` after the 101 closes that socket (1011), removes its entry and
  is logged; neither reaches the process. The listener first attaches its own raw-socket `error`
  handler (Node drops the http server's on upgrade, `ws` adds its own only after the 101), so a
  reset on a refused upgrade cannot crash the process. An unparseable target answers 400, and one
  backstop around the rest of the listener decides by a commit marker: `ws` emits `headers`
  immediately before it writes the 101, and from then on a fault destroys the socket (never HTTP
  into an upgraded stream, also when it happens between the 101 and the accept callback); a fault
  before that answers 500. Every log call in the net layer and at the HTTP boundaries is
  best-effort: a throwing logger never changes an outcome.
- **Input.** Binary frames go to `session.receive`; a text frame closes the socket (1003), a frame
  over 256 B closes it (1009, also when the server's send side is backed up: the close frame `ws`
  queued is written and a 2 s fallback terminates a client that never reads), a frame the room
  refuses ends as a closed socket. A close or error becomes `session.disconnected()` (once); the 15 s
  grace is the room's.
- **Timers.** One 10 Hz task (injectable `Scheduler`, like the purge) runs: the 45 s silence rule (a
  socket with no binary frame for `>= 45 s` is terminated and reported), `room.advance(monotonic)`
  (which also fires the 5 s HELLO deadline), then one frame per socket.
- **Tick framing.** The sink only collects the room's per-operation frames. A server frame is its
  messages back to back, so at the end of the tick each socket's frames are joined byte for byte
  into one WebSocket frame (split between messages above 65,535 B) and nothing is sent when empty.
  The room, and the bytes its per-operation frames have (3b-3 gates), do not change.
- **Backpressure.** Above 16 KiB in `bufferedAmount`, UPDATE movers become a dirty-slot set (latest
  mover per slot) and every other record is held in order. After the drain the held records go
  first (slots are reused), then one UPDATE per tick stamp with the current positions. ENTER, LEAVE
  and SLEEP of a slot drop its dirty entry. Above 256 KiB of `bufferedAmount` plus held bytes the
  socket is terminated and treated as a disconnect.
- **Closing.** `sink.close()` sends what is owed (held records and the BYE, no held positions) and
  then closes the socket; if that write throws the socket is terminated, never left open.
  `compose().stop()` refuses admissions, runs `room.shutdown()` (BYE(restart), sleepers saved),
  closes every socket (terminating one that does not answer in 2 s), then the HTTP server and the
  store. Stop always finishes its cleanup: every step (both timer stops, the room save, the
  sockets, HTTP, the store) runs even when an earlier one throws, and the first error (whatever its
  value, also a falsy one) is then rejected; a second call returns the first call's result.
- **HTTP wiring.** A request handler that fails ends its response: 500 if nothing was sent, else the
  response is destroyed. `onCharacterChanged` calls `room.refreshSleeper(id)` after a successful POST,
  PATCH or DELETE of a character (a failing listener, or a failing logger, is never an error answer).

## The client net core (`apps/web/src/net`)

No DOM, Three.js or `tools/`; every dependency is injected (`ports.ts`).

| Module             | Role                                                                   |
| ------------------ | ---------------------------------------------------------------------- |
| `session.ts`       | `NetClient`: state machine, BYE table, RESUME/HELLO, keep-alive, fault |
| `worldView.ts`     | cells, sleepers, awake players, CELL replacement, clear at WELCOME     |
| `interpolation.ts` | pure: tick unwrap, 120 ms delay, 300 ms extrapolation, 2 m snap        |
| `clockSync.ts`     | server-time offset from WELCOME/PONG, minimum-RTT sample               |
| `profiles.ts`      | PROFILE cache and request limiter (48 ids, 4/s, no duplicates)         |
| `activity.ts`      | real-input tracker for ACTIVE versus HEARTBEAT                         |
| `mover.ts`         | MOVE sender: 10 Hz, on change, quantised                               |
| `prediction.ts`    | local movement on `@stansworld/world`                                  |
| `constants.ts`     | timings                                                                |

## The bot harness (`tools/bots`, M2a-3d)

A bot is a real `ws` client that speaks `packages/protocol`: HELLO, MOVE at 10 Hz while walking
(2.5 m/s, inside one AOI cell, never corrected), ACTIVE or HEARTBEAT every 20 s, PING every 60 s,
PROFILE_REQ for what it draws, SLEEP when its tab is hidden and HELLO or RESUME to come back. Its
cadence is literal (100 ms, 20 s, 60 s): a server that ticks faster cannot change what a client
does. `BotWorld` applies the rule "a WELCOME starts a session: clear every cell, player and
profile known and rebuild from the resend" (the M2b client reuses it). `Meter` stamps every frame
with the injected clock and counts bytes (WebSocket framing included) and records per type, per
mover and the UPDATE tick stamp. Faults are set on the bot: delay, hold and burst, silent loss,
reader stall, tab visibility, drop.

`tests/integration/bot-sim.ts` drives bots against the composed server on an ephemeral port and a
temporary SQLite file. One `step()` is one server tick and is fenced both ways, so a run does not
depend on machine speed: the clock advances and the bots send; the step waits until the server has
read every frame they wrote; the server ticks; it then waits until every (unstalled) bot has read
every byte the server wrote to its socket. `tools/bots/gates.ts` holds the gates of plan section 6
as pure functions returning their violations: the figures are literals copied from the plan, a
rate is two-sided (within 15 % and at or below the budget) and records are counted, not only bytes.
Every gate has a negative control that must fail it: bots that send nothing, a 20 Hz build, a codec
that under-counts, a viewer whose UPDATEs are suppressed, a 6 ms tick in the timed process and a
child that fires no tick are end to end (`bot-gates`, `bot-tick20`, `bot-remote`); the band and
percentile boundaries are pure-function controls (`bot-gates-unit`), and `tickgate-split` pins the
script split and the CI workflow. The tick-time gate alone runs the server in a child process
(`bot-remote-child.ts`, driven over IPC by `bot-remote.ts` with the same fences) so bot CPU and
garbage are outside the measured tick, and it runs alone as its own vitest invocation
(`npm run test:tickgate`, after `test:integration`, which excludes it): the gate measures on an
otherwise idle machine because parallel vitest workers running other integration files inflated its
first attempt. The measured figures are in `docs/PROTOCOL.md`.

## Toolchain

TypeScript is pinned to 6.0.3 because typescript-eslint 8.79 refuses TypeScript 7. Vite 8, Vitest
5, ESLint 10, Prettier and Playwright are on their latest majors. The server runs from source with
`tsx`; its "build" is `tsc --noEmit`. Persistence uses only the built-in `node:sqlite`.
