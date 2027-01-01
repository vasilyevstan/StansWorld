import { decodeAppearance, encodeAppearance } from '@stansworld/characters';
import { ByeReason, RejectReason, type ClientMessage } from '@stansworld/protocol';
import type { CharacterRow } from '../store';
import type { AwakeCharacter } from './awake';
import type { RoomCore } from './core';
import { describeError } from './errors';
import type { Session } from './session';

type Of<T extends ClientMessage['type']> = Extract<ClientMessage, { type: T }>;

function reject(session: Session, reason: number): void {
  session.queue({ type: 'REJECT', reason });
}

// Saves an accepted edit and answers the editor with PROFILE. The revision grows in the same
// transaction as the change (store.updateCharacter); last_active_at moves with it, because an
// accepted edit is activity.
// Returns false when nothing was saved, so the caller spends no rate-limit token.
function commit(
  core: RoomCore,
  session: Session,
  character: AwakeCharacter,
  current: CharacterRow,
  edit: { name?: string; appearance?: Uint8Array },
): boolean {
  const mono = core.mono();
  const activeAt = Math.max(character.lastActiveAt, core.wall());
  let row;
  try {
    row = core.store.updateCharacter(character.id, edit, activeAt);
  } catch (error) {
    // The transaction rolled back: the row is unchanged. The client is told and leaves; the
    // character keeps its grace period.
    core.log(`room: saving an edit of character ${character.id} failed: ${describeError(error)}`);
    core.bye(session, ByeReason.unavailable);
    return false;
  }
  if (!row) {
    // The row vanished under an awake character: nothing sensible is left to play.
    core.sleep(character, ByeReason.unavailable);
    return false;
  }
  character.lastActiveAt = activeAt;
  character.lastActivityMono = mono;
  character.dirty = true;
  // An unencodable row (only a poisoned store reaches it) is saved but not announced: the editor
  // gets no echo and nobody a push, and the room never throws out of the operation.
  const profile = core.profileOf(row);
  if (profile) {
    session.queue(profile);
    if (row.revision !== current.revision) {
      for (const viewer of core.viewersOf(character.id)) viewer.queue(profile);
    }
  }
  if (row.revision !== current.revision) core.listener.onProfile?.(character, row.revision);
  return true;
}

// APPEARANCE: the shared validator (catalog ids, slots, compatibility, colourways), then, for a
// look that actually changes, the per-player APPEARANCE bucket that the HTTP edits also draw on.
// Refusals save nothing and spend nothing; a repeat of the current look is accepted and free.
export function appearance(
  core: RoomCore,
  session: Session,
  character: AwakeCharacter,
  message: Of<'APPEARANCE'>,
): void {
  const decoded = decodeAppearance(core.catalog, message.code);
  if (!decoded.ok) {
    reject(session, RejectReason.catalog);
    return;
  }
  const current = core.store.getCharacter(character.id);
  if (!current) {
    core.sleep(character, ByeReason.unavailable);
    return;
  }
  const code = encodeAppearance(decoded.appearance);
  const changed = Buffer.compare(code, current.appearance) !== 0;
  const mono = core.mono();
  const bucket = core.limiters.appearance.bucket(session.playerKey, mono);
  if (changed && !bucket.canTake(1, mono)) {
    reject(session, RejectReason.rate);
    return;
  }
  if (commit(core, session, character, current, { appearance: code }) && changed) {
    bucket.tryTake(1, mono);
  }
}

// RENAME: the shared name rules and blocklist, then, for a name that actually changes, the
// per-player RENAME bucket (one per 10 s) that the HTTP edits also draw on.
export function rename(
  core: RoomCore,
  session: Session,
  character: AwakeCharacter,
  message: Of<'RENAME'>,
): void {
  const result = core.nameFilter.validate(message.name);
  if (!result.ok) {
    reject(session, RejectReason.name);
    return;
  }
  const current = core.store.getCharacter(character.id);
  if (!current) {
    core.sleep(character, ByeReason.unavailable);
    return;
  }
  const changed = result.name !== current.name;
  const mono = core.mono();
  const bucket = core.limiters.rename.bucket(session.playerKey, mono);
  if (changed && !bucket.canTake(1, mono)) {
    reject(session, RejectReason.rate);
    return;
  }
  if (commit(core, session, character, current, { name: result.name }) && changed) {
    bucket.tryTake(1, mono);
  }
}
