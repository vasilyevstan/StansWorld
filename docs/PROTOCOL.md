# Protocol

Status: the codec in `packages/protocol` (M2a-1) encodes and decodes every message in both
directions, with the constants, position quantisation and interest-cell helpers. The server, the
client and the bandwidth gates that use it arrive in M2a-2 onwards.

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
  at the ends; the interior error is at most 0.78125 cm. See `quantise` and `dequantise`.
- **Interest cells.** The island is a 16 by 16 grid of 64 m cells, so a cell is one byte:
  `cellIndex(x, z) = (x >> 12) | ((z >> 12) << 4)` on quantised coordinates.

## Wire format (implemented)

Everything is little-endian. A WebSocket binary frame is a concatenation of whole messages
(`opcode u8` followed by the record); there is no length prefix, so every record is
self-delimiting. Client frames are at most 256 bytes; server frames at most 65,535. An empty
frame is an error. `decodeClientFrame` and `decodeServerFrame` return the messages in order;
`decodeClientMessage` and `decodeServerMessage` decode exactly one message and reject trailing
bytes. Encoders take the same typed messages (`encodeClientFrame`, `encodeServerFrame`,
`encodeClientMessage`, `encodeServerMessage`) and refuse out-of-range fields.

**Varints** (ids, revisions, CELL overflow): base-128, 7 bits per byte low group first, the high
bit means "more". Values are 0 to 2^28 - 1 in 1 to 4 bytes. A fifth byte, an overlong form (a
last byte of zero after a continuation, such as `80 00`) and a truncated varint are rejected.
The canonical form is the only form the encoder writes.

**Fixed fields.** x and z are u16 (1/64 m steps), heading is u8, `epoch` and `server time` are u48
(a JS number; below 2^53), `seed`, `worldHash` and `t` are u32. The `state` byte has the motion in
bits 0 to 2 (0 idle, 1 walk, 2 run, 3 wade, 4 jump, 5 fall, 6 lie) and bits 3 to 7 reserved:
any set bit, or motion 7, is rejected. Names travel as `length u8` plus UTF-8, at most 32 bytes
(PROFILE 2 to 32; a complete RENAME of 0 to 32 bytes decodes, because the 2-code-point minimum
belongs to the shared name validator and is answered with REJECT(name)), decoded with a fatal
UTF-8 decoder; encoders also refuse ill-formed UTF-16 and empty frames. Decoded appearance codes
are copies, never views of the input frame. The appearance code is 24 raw bytes whose reserved
bytes 19
to 23 must be zero (the catalogue rules live in `packages/characters`).

### Opcodes

One numbering per direction; 0 and 14 to 239 are unknown, 240 to 255 are reserved; both close
the connection.

| Client to server | Op  | Server to client | Op  |
| ---------------- | --- | ---------------- | --- |
| HELLO            | 1   | WELCOME          | 1   |
| RESUME           | 2   | CELL             | 2   |
| MOVE             | 3   | CELL_DROP        | 3   |
| HEARTBEAT        | 4   | ENTER            | 4   |
| ACTIVE           | 5   | LEAVE            | 5   |
| SLEEP            | 6   | UPDATE           | 6   |
| APPEARANCE       | 7   | SLEEP            | 7   |
| RENAME           | 8   | FORGET           | 8   |
| PROFILE_REQ      | 9   | PROFILE          | 9   |
| PING             | 10  | CORRECT          | 10  |
|                  |     | REJECT           | 11  |
|                  |     | PONG             | 12  |
|                  |     | BYE              | 13  |

Reasons: BYE 0 asleep, 1 busy, 2 full, 3 restart, 4 version, 5 unavailable, 6 kicked; FORGET
0 woke, 1 expired, 2 deleted; REJECT 0 name, 1 catalog, 2 rate; LEAVE 0 (left your area of
interest; the only value v1 sends). Other values are rejected. HELLO, RESUME and WELCOME carry the
version byte through unchecked: a mismatch is answered with BYE(version), not a decode error.

### Payload sizes, as implemented (bytes including the opcode)

| Message     | Min | Max  | Layout after the opcode                                                                              |
| ----------- | --- | ---- | ---------------------------------------------------------------------------------------------------- |
| HELLO       | 3   | 6    | version u8, id varint                                                                                |
| RESUME      | 3   | 6    | version u8, id varint                                                                                |
| MOVE        | 7   | 7    | x u16, z u16, heading u8, state u8                                                                   |
| HEARTBEAT   | 1   | 1    | -                                                                                                    |
| ACTIVE      | 1   | 1    | -                                                                                                    |
| SLEEP (C)   | 1   | 1    | -                                                                                                    |
| APPEARANCE  | 25  | 25   | code 24 B                                                                                            |
| RENAME      | 2   | 34   | length u8, UTF-8 0 to 32 B (the name validator enforces 2 code points)                               |
| PROFILE_REQ | 2   | 194  | count u8 (at most 48), count ids: `2 + n` to `2 + 4n`                                                |
| PING        | 5   | 5    | t u32                                                                                                |
| WELCOME     | 29  | 29   | version, slot, epoch u48, time u48, seed u32, hash u32, spawn x z heading, tick rate                 |
| CELL        | 4   | 631  | cell u8, count u8 (at most 48), overflow varint; 7 to 13 B per sleeper (id, x, z, heading, revision) |
| CELL_DROP   | 2   | 2    | cell u8                                                                                              |
| ENTER       | 10  | 16   | slot u8, id varint, x, z, heading, state, revision varint                                            |
| LEAVE       | 3   | 3    | slot u8, reason u8                                                                                   |
| UPDATE      | 3   | 1788 | count u8, tick u8, count times (slot, x, z, heading, state): `3 + 7n`                                |
| SLEEP (S)   | 7   | 7    | slot u8, x, z, heading                                                                               |
| FORGET      | 3   | 6    | id varint, reason u8                                                                                 |
| PROFILE     | 30  | 66   | id varint, revision varint, name length u8 + UTF-8, appearance 24 B                                  |
| CORRECT     | 6   | 6    | x, z, heading                                                                                        |
| REJECT      | 2   | 2    | reason u8                                                                                            |
| PONG        | 11  | 11   | t u32, server time u48                                                                               |
| BYE         | 2   | 2    | reason u8                                                                                            |

`codec.test.ts` computes every row from real encodes at best-case and worst-case varints.

### Helpers

- `serverTick(serverTimeMs)`: `floor(serverTimeMs / 100)`, the current tick from the WELCOME or
  PONG synchronised clock.
- `unwrapTick(referenceTick, tickByte)`: the UPDATE `tick` is the server tick modulo 256. The
  reference is the current synchronised server tick, never the previous stamp, so a late join or
  an idle gap over 12.8 s still resolves. The result is the value congruent to the stamp nearest
  the reference; an exact half turn (distance 128) resolves forward.
- `wireBytes(direction, payloadLength)`: payload plus WebSocket framing for the bandwidth gates.
  Server frames add 2 bytes, or 4 from 126 bytes; client frames add the 4-byte mask (6 bytes) and,
  like any WebSocket frame, the same 2 extended-length bytes from 126 bytes (8). Payloads are 0 to
  65,535.
- Constants: tick rate 10 Hz, the reasons above, the cell cap K = 48, the PROFILE_REQ cap 48, the
  name limits (2 to 32 bytes on the wire), the 256-byte client frame cap and the rate limits
  (`RATE_LIMITS`: MOVE 20/s with burst 40, APPEARANCE 4/s, PROFILE_REQ 4/s; `RENAME_INTERVAL_MS`
  10,000).

### What the decoder enforces

Every failure is a `ProtocolError` with a stable `code`, and nothing else can escape:
`truncated`, `trailing_bytes`, `empty_frame`, `frame_too_large`, `unknown_opcode`,
`reserved_opcode`, `varint_too_long`, `varint_noncanonical`, `reserved_state`,
`reserved_appearance`, `bad_count`, `bad_length`, `bad_utf8`, `bad_reason`, and `bad_value`
(encoder only: a field outside its range). Counts are checked before anything is read, so hostile
input cannot allocate more than its own length. It is not the decoder's job to check the rate
limits, the session rules or whether a name or look is acceptable; the server does.

## Session rules (implemented in `apps/server/src/room`)

- **Entry.** The first frame must be HELLO or RESUME within 5 s of `connect`; a decode failure
  (bad varint, unknown or reserved op, reserved state bits, over 256 B, wrong length, a server-only
  op), a second HELLO/RESUME, or a late first frame closes the session with no reply.
- **HELLO** with a wrong version is BYE(version, 4). A character that is not the player's, does not
  exist or is expired is BYE(unavailable, 5). Asleep: a full world (awake count at `MAX_AWAKE`) is
  BYE(full, 2); another awake character of the player with a live socket is BYE(busy, 1); one in
  grace is put to sleep first. The wake saves state, time and position (`wakeSpot` if the saved spot
  is blocked) before WELCOME. The same character in grace is taken over: WELCOME, position
  unchanged, no full check, activity not reset. Held by another live socket: BYE(busy).
- **RESUME** works only in grace: asleep is BYE(asleep, 0), live elsewhere BYE(busy), unknown,
  foreign or expired BYE(unavailable); otherwise the same takeover.
- **Sleep.** 120 s without activity (a changed MOVE, an accepted APPEARANCE or RENAME, a waking
  HELLO, ACTIVE) sends BYE(asleep). HEARTBEAT, PING, a rejected edit, a discarded, dropped or
  unchanged MOVE and a resync that stands still are not activity. SLEEP op and BYE(kicked) sleep at
  once. `disconnected()` keeps the character awake and standing for 15 s, then it sleeps in place
  with no message. Shutdown sleeps everyone with BYE(restart, 3).
- **MOVE.** 20/s with burst 40; an over-rate MOVE is dropped silently (never a close). A rejection
  queues CORRECT (6 B) and later MOVEs are discarded until the client's resync MOVE; 5 s without
  resync is BYE(kicked, 6) and sleep.
- **APPEARANCE / RENAME.** Refusals are REJECT(name 0 | catalog 1 | rate 2) and save nothing. A
  value equal to the current one is accepted without a token or a revision bump. An accepted change
  bumps `revision` in the same write and is echoed as PROFILE. A refused write spends no token.
- **PROFILE_REQ.** 4/s (extra ones dropped); answers, once each and in request order, the
  requester's own non-expired characters and any non-expired character this client was told about
  (ENTER, or a CELL listing it); unknown, unseen, deleted and expired ids get no reply. A row the
  wire cannot carry (an id or revision above 268,435,455) is skipped, logged once, never thrown.
- **PROFILE push.** An accepted edit that changes the revision sends PROFILE to the editor (first)
  and to every client that currently sees the character (ENTER); a listed
  sleeper whose revision changes is pushed once to each client that lists it. Nothing is sent for a
  creation, a deletion, an unchanged value or an unencodable row (the edit is still saved).
- **Size gates.** Join with 300 sleepers in range, 31 players and 71 profiles: 9,592 B calculated,
  at most 10 KB; with 48 sleepers in each of the 25 cells: 21,292 B, at most 22 KB; 20 alternating
  crossings: 3,175 B (the 5 new CELLs once). Each is measured with the real codec, worst-case id
  widths and WebSocket framing, and is two-sided (within 15 % of the calculated figure and at or
  below the budget).
- **Checkpoint.** Every 5 s, one transaction for awake characters whose position, heading or
  `last_active_at` changed.

- **Deadlines on entry.** `receive`, `disconnected` and every join first apply the due deadlines of
  that session or character (HELLO 5 s, idle 120 s, grace end 15 s, all `>=`) with the sample the
  operation uses, and a frame applies them before EACH record with its one sample. HELLO at 5,000 ms
  is refused, ACTIVE at exactly 120,000 ms is too late: the character sleeps first and the frame is
  ignored. A malformed frame is no exception: the deadlines are applied before the frame is decoded,
  and a due one ends the frame (no protocol reply, no second close); only a frame that finds nothing
  due and is malformed closes the connection quietly, which starts the grace period.
- **Grace rule.** While a character has no live socket its only sleep deadline is the grace end
  (disconnect time + 15,000 ms). The 120 s idle deadline applies while a socket is attached and
  counts from the preserved last activity; takeover or RESUME never resets it. A takeover after the
  idle time has passed yields WELCOME, then BYE(asleep) at the next settle.
- **Atomic wake.** Everything is validated first (owner, `isExpired`, version, busy, full, relocation),
  then one transaction retires the player's other grace character and wakes the target. Any failure
  rolls back, answers BYE(unavailable) and changes nothing.
- **Clock policy.** One sample per public call, taken when the call is made (`connect`, `receive`,
  `advance`: exactly one wall and one monotonic reading; a terminal or unknown session takes none).
  Wall is an integer in [0, 2^48). Monotonic is finite, >= 0 and <= MONO_MAX (2^53 - 1); on execution
  it is clamped to the high-water mark. An invalid sample makes `connect`, `receive` and `advance`
  throw `ClockError` to the caller before anything is queued or changed; `disconnected` and
  `shutdown` use the last good sample (the latest valid ingress reading; an advance floor never
  enters it) and never throw. Deadlines saturate: HELLO, idle and grace
  deadlines are `min(now + span, MONO_MAX)`, so at MONO_MAX everything with a deadline is due at
  once (the end of the representable clock, never a stranded state).
- **Commit, then notify.** A transition finishes all state changes (database, SLEEP queued, slot freed
  after it, maps, session terminal) before any sink callback runs. Sink calls happen in one flush
  step; an exception from `send` or `close` is caught there and disconnects the session. A quiet
  close discards the outbox. A session that is terminal and has delivered its last output leaves
  every registry in the same step; it accepts no inbound work, and its queued BYE is delivered once.
- **One queue.** Calls made by a sink (or any hook) while a flush runs are appended to one FIFO queue
  with their ingress sample and run, in call order, after the operation that is flushing; their
  caller input (frame bytes, id arrays) is copied first. A chain is capped at 1,000 operations per
  outermost call (`MAX_CHAINED_OPERATIONS`); the cap is checked before an operation starts, so an
  executed operation is always flushed, and at the cap the rest is dropped and the outermost call
  throws `RoomError('reentry_limit')`. The dropped jobs are disposed (`disposeQueue`), never just
  cleared: a dropped connect is terminal, its sink closed once (it sent nothing), removed from the
  registry, so its handle wakes nothing. Disposal is one pass and nothing joins the queue while it runs: a connect made by a close
  callback returns a dead handle (terminal, no clock sample, queues nothing); handleFrame, advance,
  handleDisconnected, forget and shutdown called then are validated but dropped with the rest of the
  chain. A dead handle still pending after the settle bound (100 passes) is closed by the next
  operation's flush. `deliverAll` isolates an encoder fault per session: the first programming
  error is rethrown (it wins over the operation's own error and the cap), later ones are logged,
  and the drain always resets. A handle this room did not issue takes no clock sample and is
  ignored (ownership is checked before its state is read). User code (sinks, hooks, the logger)
  runs only inside the drain loop (calls queue FIFO), inside the disposal pass (calls validated,
  then dropped) or once the room is quiet (a call is an ordinary new operation). Malformed input
  gets no decoder reply, but a due idle transition still emits
  BYE(asleep). The cap bounds executed work, not the queue length: what one callback queues
  is that callback's own business.
- **Observers cannot affect the room.** `log` and every listener hook (`onAttach`, `onSleep`,
  `onMove`, `onProfile`, `onForget`) are wrapped once: an error in a hook is logged and swallowed,
  a logger that throws is dropped silently, a value that cannot be printed gets a fixed text (one safe printer covers every message the room builds), a thrown value that escapes the disposal of the queue is printed only when the room is quiet (its text conversion may call back into the room; those calls are ordinary new operations, and `pendingOperations` is zero when the call returns or throws; every other diagnostic that prints a user value is built in one of three places: the drain loop, a disposal pass, or a quiet room (the chain-cap log and the late-fault log run in a quiet room); values checked at ingress are printed in the caller's state, before anything is queued), the helpers of the room core are not public members (`bye` and the like cannot be called on a `Room`), and every executed operation is flushed in a `finally` (defence in depth). An error of
  the outermost operation itself (for example a failed SLEEP write) still reaches its caller; a
  queued operation's error is logged.
- **Interest: sleepers (3b-1).** After WELCOME (same frame) the server queues one CELL for every
  cell of the 5x5 square around the player (9 to 25, ascending cell index, empty ones included).
  A CELL replaces everything the client knew for that cell and lists at most 48 sleepers (own
  first, then ascending id) with the overflow count; the viewer's own character is never listed.
  A cell is subscribed within Chebyshev distance 2 and dropped (CELL_DROP) only beyond 3, so
  walking back and forth over a border repeats nothing. A changed cell is resent only on the tick,
  at most once per 10 s per cell per session, and only if its content differs. FORGET(woke,
  expired, deleted) is immediate and only for ids the client was told about, one per session. Expired
  sleepers are not admitted to a first listing or a new subscription, but a replacement CELL keeps an
  expired entry the client already knows (it holds its slot first) until the purge announces
  FORGET(expired); a refresh never does. That knowledge ends only at a FORGET or at the CELL_DROP of
  the cell that lists the entry, not when the sleeper moves: the cell it was listed in keeps the
  record as last sent until the purge. An id or revision beyond 2^28-1 (or a fractional one) is
  left out of listings. A takeover of a character in its grace period gets the full AOI again.
- **Edit limits** (HTTP and room) use the monotonic clock, so a wall-only step refills nothing.
- **Presence (3b-2).** ENTER (both ways) when two awake players are within 2 cells; LEAVE(0) only
  when one is beyond 3 cells (never for a disconnect: the player stays during the grace period,
  then SLEEP is sent and only after it is queued is the slot reused). UPDATE: one frame per viewer
  per server tick, only changed movers, ascending slot, `tick` = server tick mod 256; a mover with
  no accepted MOVE (a repeat counts) for 500 ms is shown with state 0 once, and the next accepted
  MOVE restores its motion. WELCOME starts a session: the client discards every cell and player it
  knew and rebuilds from the resend. A takeover or RESUME starts a fresh AOI (ENTER only within 2
  cells), so a peer the old socket kept by hysteresis appears when it comes within 2 cells.

## Transport rules (M2a-3c)

- One WebSocket per session at `/ws`; client frames are binary, at most 256 B (a text frame or a
  longer frame closes the socket). The server sends one binary frame per tick and socket, only when
  it has something to say; a frame is at most 65,535 B. Exception: when one tick's messages exceed
  that, they are split between whole messages into several frames (a message is never cut).
- A socket silent for 45 s (no binary frame) is terminated. A socket whose unsent bytes pass 16 KiB
  gets position updates as the latest position per slot after the drain, lifecycle records first;
  past 256 KiB pending it is terminated.

## Client rules (M2b-1a, `apps/web/src/net`)

- **States.** title, loading, world, asleep (asleep, restart, kicked), disconnected, busy, full,
  outdated (version, protocol, world). BYE: asleep goes to Asleep (to Title after "back to title",
  which sends SLEEP); busy, full; restart and kicked go to Asleep; version goes to outdated; unavailable
  goes to Title.
- **HELLO and RESUME.** HELLO starts, wakes and takes over. RESUME is sent only automatically, after a
  socket error or close while awake and only inside the 15 s grace, retried every 1 s; never to wake a
  sleeper. The grace has one monotonic end (15 s after the drop): no attempt opens or sends RESUME at or
  after it, whatever order the runtime dispatches timers and open events in. A RESUME answered by
  BYE(asleep, busy, unavailable) ends in the state the BYE names. "Back to title" leaves any state,
  including outdated, for Title.
- **Clear at WELCOME.** The client drops every cell and player it knew and rebuilds from the resend;
  the profile cache stays. A WELCOME also discards input from before it (it is not activity in the
  new session) and a tick rate other than 10 or another protocol version is outdated(version).
- **Profiles.** PROFILE_REQ only for the nearest 40 sleepers and the awake players in range, at most
  48 ids per request, 4 requests per second, none duplicated while in flight.
- **Clock.** Server time from WELCOME and PONG, PING every 60 s, minimum-RTT sample wins (one slow
  sample does not move it). The PONG carries the server's ingress time (`room/play.ts`) and the reply
  waits for the tick flush, so the offset has an error of up to about 50 ms. Remote players are drawn
  120 ms in the past by the u8 UPDATE tick unwrapped against the synchronised 100 ms ticks,
  extrapolated at most 300 ms, snapped above 2 m. The snapshot made at ENTER is provisional: the
  first UPDATE for the slot replaces it.
- **Keep-alive.** Every 20 s ACTIVE if real input happened (key, mouse button, wheel, touch, look),
  else HEARTBEAT. A tab hidden for 60 s in all sends SLEEP; the hidden clock runs across a RESUME
  (it also runs while disconnected) and a HELLO session starts its own.
- **Movement.** MOVE at most 10 Hz, only on change, quantised, state bits 3 to 7 zero, no y; after
  CORRECT the client applies it, discards pending MOVEs and sends one for the corrected position.
  Heading byte = atan2(dx, dz) / 2pi * 256 (0 is +z, 64 is +x). The local prediction moves in steps of
  at most 0.2 s, each checked against the walkable test (the server samples a path every 1 m), so a
  long frame cannot cross a wall. The server validates the straight chord from the last accepted
  MOVE, not the route, so a step is also taken only when that chord from the last pose the client
  sent (the corrected pose after a CORRECT) passes the server's own path check.
- **World pack.** A WELCOME `worldHash` different from the loaded world's sends no MOVE, calls
  `reload()` and HELLOs again (not when the session was left meanwhile); a second mismatch in a row
  ends in outdated(world).
- **Strict decoding.** A frame that does not decode, an unknown or reserved opcode or reason, a text
  frame, a second WELCOME or a world message before WELCOME closes the socket (4002) and ends in
  outdated(protocol); nothing throws out of the socket callback.
- **Close codes.** A browser's `WebSocket.close(code)` accepts only 1000 and 3000 to 4999, so the
  client closes with 1000 (normal), 4002 (fault) or 4008 (no WELCOME within 10 s); the server only
  logs the code.

## Targets for M2

These are the budgets of M2. The room measured the join and crossings (3a/3b); the bot harness
(3d) measures all of them over real sockets, see "Measured vs calculated" below.

| Case                            | Budget     |
| ------------------------------- | ---------- |
| One movement update             | 7 bytes    |
| Idle awake player, upstream     | ≤ 1 B/s    |
| Idle awake player, downstream   | ≤ 0.5 B/s  |
| Moving, upstream                | ≤ 200 B/s  |
| 20 visible movers, downstream   | ≤ 2.0 KB/s |
| Join with 300 sleepers in range | ≤ 10 KB    |
| Server tick, 100 bots           | p99 ≤ 5 ms |

## Measured vs calculated (M2a-3d)

The bot harness (`tools/bots`, driven by `tests/integration/bot-sim.ts`) measures these over real
`ws` sockets on the injected clock. Every byte is counted at the client with the WebSocket framing
(client frames 6 B, 8 from 126 B; server frames 2 B, 4 from 126 B) and every record is counted
too. A rate gate is two-sided: within 15 % of "Calculated" and at or below "Budget". Three kinds
of figure appear below: exact fixture totals (the bytes and frames of a deterministic run, pinned to
the byte), tolerated counts (records per mover 100 ± 5 and the tick stamp 100 ± 2 per 10 s window,
the rate bands), and control-only helpers (the unit tests of the gate functions, not an end-to-end
run). The window is stated.

| Case                                            | Calculated       | Budget     | Measured (window)                       |
| ----------------------------------------------- | ---------------- | ---------- | --------------------------------------- |
| Idle up: 5 HEARTBEAT (20..100 s), 1 PING (60 s) | 0.53 B/s         | ≤ 1 B/s    | 0.533 B/s (20 s to 80 s); 46 B in 110 s |
| Idle down: 1 PONG                               | 0.22 B/s         | ≤ 0.5 B/s  | 0.217 B/s; 13 B in 110 s                |
| Moving up: 100 MOVE per 10 s                    | 130 B/s          | ≤ 200 B/s  | 130 B/s (+ 0.7 B/s of ACTIVE)           |
| 20 visible movers                               | 1.47 KB/s        | ≤ 2.0 KB/s | 1,470 B/s (147 B per tick)              |
| 31 visible movers                               | 2.24 KB/s        | ≤ 3.0 KB/s | 2,240 B/s (224 B per tick)              |
| 100 bots, each seeing 99 movers                 | 7.00 KB/s        | ≤ 9 KB/s   | 7,000 B/s (700 B per tick), all 100     |
| Sleepers in view                                | 0 B/s            | 0 B/s      | 0 B beyond the keep-alive answer        |
| Records per mover per 10 s; tick stamp per 10 s | 100 ± 5; 100 ± 2 | same       | 100; 100                                |
| Join: 300 sleepers, 31 players, 71 profiles     | 9,592 B          | ≤ 10 KB    | 9,223 B                                 |
| Join: 48 sleepers in each of the 25 cells       | 21,292 B         | ≤ 22 KB    | 20,923 B                                |
| 20 alternating crossings                        | 3,175 B          | ≤ 3,175 B  | 3,144 B                                 |
| Server tick, 100 bots                           | —                | p99 ≤ 5 ms | recorded by the test (see below)        |

The join and crossing figures are the same over the WebSocket as at room level
(`apps/server/src/room/size-gates.test.ts`): the room already batches one frame per flush and the
net layer sends each as one WebSocket frame, so nothing is added or saved. Both tests pin the same
bytes. The steady-state downstream figures are measured after the join, once every profile is held
and the 10 s cell refresh has passed; a window that contains a CELL or PROFILE is not the steady
state and is not what the gate measures.

The tick gate times only the real tick work (`advance` and `flush`) for 600 ticks after 100 warm-up
ticks with 100 bots (the join, then the 100 warm-up ticks, then the 600 measured ones; the join
transient is over within 6 ticks of the WELCOME, so nothing else is run in between), on a machine
whose one-minute load average is below 4 (the test waits for it
and records the load); one timing-only rerun is allowed and both results are printed. A first
attempt that is starved or has the wrong number of ticks fails at once, with no rerun: it measured
nothing. Every step
must be exactly one real `room.advance` (the child counts them), and in each attempt every bot must
have read at least 85 % of the calculated 99-mover downstream (700 B per tick) in the measured
window, so a gate over an idle or stopped server fails. A fixture
with a 6 ms tick must fail the gate, both as a synthetic tick and as a tick spun inside the timed
server process. The log line also splits the tick into `advance` and `flush`
(p50 and p99 of each) and counts the GC pauses that fall inside the measured ticks. On the CI runner
the first version of the gate read p99 5.7 and 6.5 ms; `Presence.tick` worked out what every mover
shows once per viewer and subject (99 x 99 times per tick), and now does it once per mover per
tick. The frames are byte-identical (pinned in `presence.test.ts`); the runner then reads p99 3.6 ms.
A 20-job CI matrix of the in-process gate still failed both attempts in 5 jobs (whole-tick p99 up
to 8.4 ms, advance p99 up to 5.8 ms), with no periodic slow tick (the slowest ticks are spread over
the index modulo 50, so it is not the 5 s checkpoint). The gate therefore measures the server in its
own process (`tests/integration/bot-remote-child.ts`), driven over IPC by the bots in the test
process, with the same definition: the server times `advance` plus `flush` of each tick itself.
The gate also runs alone: `npm run check` runs `test:integration` (everything except the gate file),
then `test:tickgate` (the gate file only), so nothing else runs beside it. While it shared vitest's
parallel workers with the other integration files, 17 of 20 CI jobs needed the rerun (first
attempt p99 up to 14 ms, rerun at most 4.8 ms); alone, 1 of 20 did (first attempt p99 2.7-5.0 ms,
median 3.3). The gate is never skipped, and `tickgate-split.test.ts` fails if the file is in both
steps or in neither. The load gate waits (up to 240 s) for the one-minute load average to fall
below 4 after the previous step; the runner showed at most 3.3.

Negative controls that must fail their gate: bots that send nothing, a server build that ticks at
20 Hz (the tick stamp advances twice as fast), and a codec that drops a record.
