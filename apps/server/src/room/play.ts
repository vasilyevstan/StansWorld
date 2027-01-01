import { ByeReason, type ClientMessage } from '@stansworld/protocol';
import { encodeAppearance, renderableAppearance } from '@stansworld/characters';
import { isGone } from '../api/view';
import type { AwakeCharacter } from './awake';
import type { RoomCore } from './core';
import type { Session } from './session';

type Of<T extends ClientMessage['type']> = Extract<ClientMessage, { type: T }>;

// MOVE: a rate limit, then the shared validator. Over the rate the MOVE is dropped (no reply, not
// activity): the client sends at most 10 per second, so only a burst after a stall or a flooding
// client meets the limit, and the next accepted MOVE resynchronises through the validator.
export function move(
  core: RoomCore,
  session: Session,
  character: AwakeCharacter,
  message: Of<'MOVE'>,
): void {
  const mono = core.mono();
  if (!session.moveBucket.tryTake(1, mono)) return;
  const before = character.validator.authority;
  const decision = character.validator.move(
    { x: message.x, z: message.z, heading: message.heading, state: message.state },
    mono,
  );
  switch (decision.kind) {
    case 'accept': {
      // Presence follows every accepted MOVE (a repeat postpones idle and restores the motion); the
      // public hook and the 120 s activity clock follow only one that changes something.
      const changed =
        message.x !== before.x ||
        message.z !== before.z ||
        message.heading !== before.heading ||
        message.state !== character.motion;
      if (changed) {
        character.motion = message.state;
        core.markActive(character, mono);
      }
      core.moveAccepted(character);
      if (changed) core.listener.onMove?.(character);
      break;
    }
    case 'correct':
      session.queue({ type: 'CORRECT', x: decision.x, z: decision.z, heading: decision.heading });
      break;
    case 'discard':
      break;
    case 'kick':
      core.sleep(character, ByeReason.kicked);
      break;
  }
}

export function ping(core: RoomCore, session: Session, t: number): void {
  session.queue({ type: 'PONG', t, serverTime: core.wall() });
}

// PROFILE_REQ: this stage serves the requester's own characters only (the viewer profile cache
// comes with the next stage). Unknown, foreign, deleted and expired ids get no reply, and over
// 4 requests per second the request is dropped.
export function profileRequest(core: RoomCore, session: Session, message: Of<'PROFILE_REQ'>): void {
  if (!session.profileBucket.tryTake(1, core.mono())) return;
  const now = core.wall();
  for (const id of new Set(message.ids)) {
    const row = core.store.getCharacter(id);
    if (!row || Buffer.compare(row.playerId, session.playerId) !== 0) continue;
    if (isGone(row, now, core.config.ttlMs)) continue;
    session.queue({
      type: 'PROFILE',
      id: row.id,
      revision: row.revision,
      name: row.name,
      appearance: encodeAppearance(renderableAppearance(core.catalog, row.appearance)),
    });
  }
}
