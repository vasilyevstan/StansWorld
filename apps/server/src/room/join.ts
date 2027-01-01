import {
  ByeReason,
  PROTOCOL_VERSION,
  TICK_RATE_HZ,
  dequantise,
  quantise,
} from '@stansworld/protocol';
import { MoveValidator, WorldError, wakeSpot } from '@stansworld/world';
import { isGone } from '../api/view';
import { CharacterState, type CharacterRow } from '../store';
import type { AwakeCharacter } from './awake';
import type { RoomCore } from './core';
import { RoomError } from './errors';
import type { Session } from './session';

type JoinKind = 'hello' | 'resume';

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.compare(a, b) === 0;
}

// The quantised position a character wakes at: where it lay down, or the nearest walkable sample
// when terrain changes made that spot blocked (plan 5.5).
function wakeTarget(core: RoomCore, row: CharacterRow): { x: number; z: number } {
  const saved = { x: dequantise(quantise(row.x)), z: dequantise(quantise(row.z)) };
  const spot = wakeSpot(core.roomWorld.world, saved);
  return { x: quantise(spot.x), z: quantise(spot.z) };
}

function welcome(core: RoomCore, session: Session, character: AwakeCharacter): void {
  const { store } = core;
  const position = character.validator.authority;
  session.queue({
    type: 'WELCOME',
    version: PROTOCOL_VERSION,
    slot: character.slot,
    epoch: store.worldEpochMs,
    serverTime: core.wall(),
    seed: store.worldSeed,
    worldHash: core.roomWorld.worldHash,
    spawnX: position.x,
    spawnZ: position.z,
    spawnHeading: position.heading,
    tickRate: TICK_RATE_HZ,
  });
}

// HELLO and RESUME, exactly as plan 5.5 and section 6 describe them. Every refusal is a BYE and
// changes nothing; the only state changes happen once the request is accepted.
export function join(
  core: RoomCore,
  session: Session,
  message: { version: number; characterId: number },
  kind: JoinKind,
): void {
  const mono = core.mono();
  if (message.version !== PROTOCOL_VERSION) {
    core.bye(session, ByeReason.version);
    return;
  }
  const unavailable = () => core.bye(session, ByeReason.unavailable);

  const first = core.store.getCharacter(message.characterId);
  if (!first || !sameBytes(first.playerId, session.playerId)) {
    unavailable();
    return;
  }

  // A grace or idle period that ran out before this request arrived has already ended it.
  const held = core.awakeById.get(first.id);
  if (held) core.sleepIfDue(held, mono);
  const other = core.awakeByPlayer.get(session.playerKey);
  if (other) core.sleepIfDue(other, mono);

  const row = core.store.getCharacter(first.id);
  if (!row || isGone(row, core.wall(), core.config.ttlMs)) {
    unavailable();
    return;
  }

  const current = core.awakeById.get(row.id);
  if (current) {
    // Another live socket holds it: busy. Otherwise the character is in grace: takeover.
    if (current.session) core.bye(session, ByeReason.busy);
    else takeover(core, session, current, mono);
    return;
  }
  if (row.state === CharacterState.awake) {
    // The database says awake but this room does not hold it: someone else does.
    core.log(`room: character ${row.id} is awake in the database but not in this room`);
    core.bye(session, ByeReason.busy);
    return;
  }
  if (kind === 'resume') {
    core.bye(session, ByeReason.asleep);
    return;
  }
  wake(core, session, row, other, mono);
}

function takeover(core: RoomCore, session: Session, character: AwakeCharacter, mono: number): void {
  // A new socket means a new validator: a client that was out of sync starts from the server's
  // position, which WELCOME tells it. Activity is not reset and the slot is already held.
  character.validator = new MoveValidator(
    core.roomWorld.world,
    character.validator.authority,
    mono,
  );
  character.graceEndsMono = undefined;
  attach(core, session, character, 'takeover');
}

function wake(
  core: RoomCore,
  session: Session,
  row: CharacterRow,
  other: AwakeCharacter | undefined,
  mono: number,
): void {
  // `other` is this player's other awake character: only reachable here in its grace (a live
  // socket made the whole request busy), and it is put to sleep first, freeing its slot.
  if (other?.session) {
    core.bye(session, ByeReason.busy);
    return;
  }
  const awakeAfter = core.awakeById.size - (other ? 1 : 0);
  if (awakeAfter >= core.config.maxAwake) {
    core.bye(session, ByeReason.full);
    return;
  }
  let target: { x: number; z: number };
  try {
    target = wakeTarget(core, row);
  } catch (error) {
    if (!(error instanceof WorldError)) throw error;
    core.log(`room: no walkable wake spot for character ${row.id}: ${error.message}`);
    core.bye(session, ByeReason.unavailable);
    return;
  }

  if (other) core.sleep(other, undefined);
  const woken = core.store.wakeCharacter(session.playerId, row.id);
  if (!woken.ok) {
    core.bye(session, woken.reason === 'awake' ? ByeReason.busy : ByeReason.unavailable);
    return;
  }
  const authority = { x: target.x, z: target.z, heading: woken.character.heading };
  const character = core.addAwake({
    id: row.id,
    playerId: session.playerId,
    playerKey: session.playerKey,
    validator: new MoveValidator(core.roomWorld.world, authority, mono),
    motion: 0,
    session: undefined,
    graceEndsMono: undefined,
    lastActivityMono: mono,
    lastActiveAt: woken.character.lastActiveAt,
    dirty: false,
  });
  // The wake position is saved before WELCOME is queued, so a crash right after cannot resurrect
  // the blocked spot.
  if (dequantise(target.x) !== woken.character.x || dequantise(target.z) !== woken.character.z) {
    core.store.checkpointAwake([
      {
        id: row.id,
        x: dequantise(target.x),
        z: dequantise(target.z),
        heading: authority.heading,
        lastActiveAt: woken.character.lastActiveAt,
      },
    ]);
  }
  core.store.touchPlayer(session.playerId);
  attach(core, session, character, 'wake');
}

function attach(
  core: RoomCore,
  session: Session,
  character: AwakeCharacter,
  kind: 'wake' | 'takeover',
): void {
  if (session.state !== 'awaiting') throw new RoomError('bad_argument', 'session already joined');
  character.session = session;
  session.character = character;
  session.state = 'active';
  welcome(core, session, character);
  core.listener.onAttach?.(character, session, kind);
}
