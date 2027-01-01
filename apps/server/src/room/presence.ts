import { LeaveReason, TICK_MS, VARINT_MAX, type Mover } from '@stansworld/protocol';
import type { Store } from '../store';
import { DROP_RADIUS, SUBSCRIBE_RADIUS, cellDistance, cellOf } from './aoi';
import type { AwakeCharacter } from './awake';
import type { Session } from './session';

// A mover with no accepted MOVE for this long is shown as idle (state 0); the validator's own
// motion class is never touched.
export const IDLE_AFTER_MS = 500;

export interface PresenceOptions {
  store: Store;
  // The current operation's one clock sample; presence never reads a clock itself.
  mono(): number;
  wall(): number;
  log?: (message: string) => void;
}

interface Tracked {
  readonly character: AwakeCharacter;
  revision: number;
  lastMoveMono: number;
  cell: number;
}

interface Shown {
  slot: number;
  x: number;
  z: number;
  heading: number;
  state: number;
}

interface Viewing {
  session: Session;
  // What this client has been told about each awake player it currently sees.
  known: Map<number, Shown>;
}

// Awake players as seen by each other: ENTER and LEAVE by pair visibility (start within 2 cells,
// keep until beyond 3), one batched UPDATE per viewer per tick with changes only, SLEEP when a
// player becomes a sleeper. Pure: no sockets, timers or clock reads.
export class Presence {
  private readonly tracked = new Map<number, Tracked>();
  private readonly viewing = new Map<number, Viewing>();
  private readonly reported = new Set<number>();

  constructor(private readonly options: PresenceOptions) {}

  // Whether this viewer's client has been told about the awake player and not yet told it left.
  knows(viewerId: number, id: number): boolean {
    return this.viewing.get(viewerId)?.known.has(id) ?? false;
  }

  // The sessions whose clients currently see the awake player.
  viewersOf(id: number): Session[] {
    const sessions: Session[] = [];
    for (const viewer of this.viewing.values()) {
      if (viewer.known.has(id)) sessions.push(viewer.session);
    }
    return sessions;
  }

  attach(character: AwakeCharacter, session: Session, kind: 'wake' | 'takeover'): void {
    if (kind === 'wake') {
      const row = this.options.store.getCharacter(character.id);
      this.tracked.set(character.id, {
        character,
        revision: row?.revision ?? 1,
        lastMoveMono: this.options.mono(),
        cell: this.cellOf(character),
      });
    }
    const viewer = this.viewing.get(character.id);
    if (viewer && kind === 'takeover') {
      viewer.session = session;
      viewer.known = new Map();
    } else {
      this.viewing.set(character.id, { session, known: new Map() });
    }
    this.reconcileAll();
  }

  moved(character: AwakeCharacter): void {
    const entry = this.tracked.get(character.id);
    if (!entry) return;
    entry.lastMoveMono = this.options.mono();
    const cell = this.cellOf(character);
    if (cell === entry.cell) return;
    entry.cell = cell;
    this.reconcileAll();
  }

  slept(character: AwakeCharacter): void {
    if (!this.tracked.has(character.id)) return;
    const { x, z, heading } = character.validator.authority;
    for (const viewer of this.viewing.values()) {
      if (!viewer.known.delete(character.id)) continue;
      viewer.session.queue({ type: 'SLEEP', slot: character.slot, x, z, heading });
    }
    this.viewing.delete(character.id);
    this.tracked.delete(character.id);
  }

  profile(character: AwakeCharacter, revision: number): void {
    const entry = this.tracked.get(character.id);
    if (entry) entry.revision = revision;
  }

  tick(): void {
    const stamp = Math.floor(this.options.wall() / TICK_MS) % 256;
    // What a subject shows is the same for every viewer: work it out once per tick, not once per
    // viewer and subject.
    const shownNow = new Map<number, Shown | undefined>();
    const shownOfId = (subject: number): Shown | undefined => {
      if (shownNow.has(subject)) return shownNow.get(subject);
      const entry = this.tracked.get(subject);
      const shown = entry ? this.shownOf(entry) : undefined;
      shownNow.set(subject, shown);
      return shown;
    };
    for (const viewer of this.viewing.values()) {
      const movers: Mover[] = [];
      let ascending = true;
      for (const [subject, shown] of viewer.known) {
        const now = shownOfId(subject);
        if (!now) continue;
        if (same(shown, now)) continue;
        viewer.known.set(subject, now);
        // Shown is frozen, so every viewer shares the one object and no write can reach another.
        if (ascending && movers.length > 0 && movers[movers.length - 1]!.slot > now.slot) {
          ascending = false;
        }
        movers.push(now);
      }
      if (movers.length === 0) continue;
      if (!ascending) movers.sort((a, b) => a.slot - b.slot);
      viewer.session.queue({ type: 'UPDATE', tick: stamp, movers });
    }
  }

  private cellOf(character: AwakeCharacter): number {
    const { x, z } = character.validator.authority;
    return cellOf(x, z);
  }

  private shownOf(entry: Tracked): Shown {
    const { character } = entry;
    const { x, z, heading } = character.validator.authority;
    const idle = this.options.mono() - entry.lastMoveMono >= IDLE_AFTER_MS;
    return Object.freeze({
      slot: character.slot,
      x,
      z,
      heading,
      state: idle ? 0 : character.motion,
    });
  }

  // A row whose id or revision the wire cannot carry (only a poisoned store reaches it) is never
  // announced, logged once per id; presence must not throw out of a neighbour's operation.
  private encodable(entry: Tracked): boolean {
    const ok = (v: number) => Number.isInteger(v) && v >= 0 && v <= VARINT_MAX;
    if (ok(entry.character.id) && ok(entry.revision)) return true;
    if (!this.reported.has(entry.character.id)) {
      this.reported.add(entry.character.id);
      this.options.log?.(
        `presence: character ${entry.character.id} (revision ${entry.revision}) cannot be encoded and is never announced`,
      );
    }
    return false;
  }

  private reconcileAll(): void {
    for (const id of this.viewing.keys()) this.reconcile(id);
  }

  private reconcile(viewerId: number): void {
    const viewer = this.viewing.get(viewerId);
    const self = this.tracked.get(viewerId);
    if (!viewer || !self) return;
    const leaving: number[] = [];
    for (const subject of viewer.known.keys()) {
      const entry = this.tracked.get(subject);
      if (!entry || cellDistance(self.cell, entry.cell) > DROP_RADIUS) leaving.push(subject);
    }
    for (const subject of leaving) {
      const shown = viewer.known.get(subject)!;
      viewer.known.delete(subject);
      viewer.session.queue({ type: 'LEAVE', slot: shown.slot, reason: LeaveReason.aoi });
    }
    const entering = [...this.tracked.values()]
      .filter(
        (entry) =>
          entry.character.id !== viewerId &&
          !viewer.known.has(entry.character.id) &&
          cellDistance(self.cell, entry.cell) <= SUBSCRIBE_RADIUS &&
          this.encodable(entry),
      )
      .sort((a, b) => a.character.slot - b.character.slot);
    for (const entry of entering) {
      const shown = this.shownOf(entry);
      viewer.known.set(entry.character.id, shown);
      viewer.session.queue({
        type: 'ENTER',
        slot: shown.slot,
        id: entry.character.id,
        x: shown.x,
        z: shown.z,
        heading: shown.heading,
        state: shown.state,
        revision: entry.revision,
      });
    }
  }
}

const same = (a: Shown, b: Shown): boolean =>
  a.x === b.x && a.z === b.z && a.heading === b.heading && a.state === b.state;
