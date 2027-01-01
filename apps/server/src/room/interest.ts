import {
  ForgetReason,
  VARINT_MAX,
  quantise,
  type ServerMessage,
  type Sleeper,
} from '@stansworld/protocol';
import { isExpired } from '../expiry';
import { playerKey } from '../identity';
import type { CharacterRow, Store } from '../store';
import { CharacterState } from '../store';
import {
  CELL_RESEND_MS,
  DROP_RADIUS,
  SUBSCRIBE_RADIUS,
  cellDistance,
  cellOf,
  cellsAround,
} from './aoi';
import type { Session } from './session';
import { SleeperIndex, type CellListing, type IndexedSleeper, type SleeperEntry } from './sleepers';

const isVarint = (value: number): boolean =>
  Number.isInteger(value) && value >= 0 && value <= VARINT_MAX;

// What interest management reads of an awake character (an AwakeCharacter satisfies it).
export interface Viewer {
  readonly id: number;
  readonly playerKey: string;
  readonly session: Session | undefined;
  readonly validator: { readonly authority: { readonly x: number; readonly z: number } };
}

export interface InterestOptions {
  store: Store;
  ttlMs: number;
  // The current operation's one clock sample; interest never reads a clock itself.
  mono(): number;
  wall(): number;
  log?: (message: string) => void;
  // The PROFILE of a row for the push to clients that list an edited sleeper.
  profileOf?(row: CharacterRow): ServerMessage | undefined;
}

// What one client has been told about one cell.
interface CellState {
  known: CellListing;
  sentAt: number;
  // Something changed since the last CELL; the next tick compares and resends if it is due.
  dirty: boolean;
}

interface Subscription {
  readonly playerKey: string;
  readonly session: Session;
  center: number;
  readonly cells: Map<number, CellState>;
}

function sameListing(a: CellListing, b: CellListing): boolean {
  return (
    a.overflow === b.overflow &&
    a.sleepers.length === b.sleepers.length &&
    a.sleepers.every((s, i) => {
      const t = b.sleepers[i];
      return (
        s.id === t.id &&
        s.x === t.x &&
        s.z === t.z &&
        s.heading === t.heading &&
        s.revision === t.revision
      );
    })
  );
}

const sameEntry = (a: SleeperEntry, b: SleeperEntry): boolean =>
  a.id === b.id &&
  a.playerKey === b.playerKey &&
  a.x === b.x &&
  a.z === b.z &&
  a.heading === b.heading &&
  a.revision === b.revision &&
  a.lastActiveAt === b.lastActiveAt;

function entryOf(row: CharacterRow): SleeperEntry {
  return {
    id: row.id,
    playerKey: playerKey(row.playerId),
    x: quantise(row.x),
    z: quantise(row.z),
    heading: row.heading,
    revision: row.revision,
    lastActiveAt: row.lastActiveAt,
  };
}

// Plan section 6, the sleeper half of interest management: which sleepers each awake client is
// told about, in 64 m cells. The index of sleepers is built from the store once and kept current
// by the room's hooks; a client follows a 5 x 5 block of cells around it and lets go of a cell only
// beyond 7 x 7. Every change to a cell is resent as a whole CELL, at most once per 10 s per cell per
// client, and only when what the client knows would actually differ; FORGET goes out at once. It
// owns no socket, no timer and no clock: messages are queued on sessions, and the room flushes them.
export class Interest {
  private readonly index = new SleeperIndex();
  private readonly subs = new Map<number, Subscription>();
  private readonly reported = new Set<number>();

  constructor(private readonly options: InterestOptions) {
    const wall = options.wall();
    for (const row of options.store.listAsleep()) {
      if (!isExpired(wall, row.lastActiveAt, options.ttlMs)) this.index.add(entryOf(row));
    }
  }

  get sleeperCount(): number {
    return this.index.size;
  }

  // The cells a character's client currently follows, ascending (empty when it has none).
  subscribed(characterId: number): number[] {
    const sub = this.subs.get(characterId);
    return sub ? [...sub.cells.keys()].sort((a, b) => a - b) : [];
  }

  // Whether this viewer's client lists the sleeper in a cell it currently follows.
  knows(viewerId: number, id: number): boolean {
    const sub = this.subs.get(viewerId);
    if (!sub) return false;
    for (const state of sub.cells.values()) {
      if (state.known.sleepers.some((s) => s.id === id)) return true;
    }
    return false;
  }

  // A session now controls the character. A woken character stops being a sleeper first (viewers
  // are told), then the client gets its whole AOI.
  attach(viewer: Viewer, session: Session, kind: 'wake' | 'takeover'): void {
    const center = this.centerOf(viewer);
    if (kind === 'wake') this.remove(viewer.id, ForgetReason.woke);
    const sub: Subscription = { playerKey: viewer.playerKey, session, center, cells: new Map() };
    this.subs.set(viewer.id, sub);
    for (const cell of cellsAround(center, SUBSCRIBE_RADIUS)) this.subscribe(sub, cell);
  }

  // An accepted MOVE: follow the player across a cell border.
  moved(viewer: Viewer): void {
    const sub = this.subs.get(viewer.id);
    if (!sub) return;
    const center = this.centerOf(viewer);
    if (center === sub.center) return;
    sub.center = center;
    for (const cell of cellsAround(center, SUBSCRIBE_RADIUS)) {
      if (!sub.cells.has(cell)) this.subscribe(sub, cell);
    }
    for (const cell of [...sub.cells.keys()].sort((a, b) => a - b)) {
      if (cellDistance(cell, center) > DROP_RADIUS) {
        sub.cells.delete(cell);
        sub.session.queue({ type: 'CELL_DROP', cell });
      }
    }
  }

  // The character fell asleep: its client follows nothing more and the character is a sleeper.
  slept(viewer: Viewer): void {
    this.subs.delete(viewer.id);
    this.changed(viewer.id);
  }

  // Characters left the database (the purge): FORGET to whoever lists them.
  forgotten(ids: readonly number[], reason: number): void {
    for (const id of ids) this.remove(id, reason);
  }

  // Rows the wire cannot name (an id above the varint range) leave the index and every client's
  // record without a message: nobody was ever told about them.
  discard(ids: readonly number[]): void {
    for (const id of ids) this.remove(id, ForgetReason.expired, false);
  }

  // Re-reads one character from the store and brings the index in line with it: a new or edited
  // sleeper is listed (after the next tick), one that is gone, awake or expired is forgotten.
  changed(id: number): void {
    const row = this.options.store.getCharacter(id);
    if (!row) return this.remove(id, ForgetReason.deleted);
    if (row.state === CharacterState.awake) return this.remove(id, ForgetReason.woke);
    // An expired row is announced only by the purge (FORGET expired): a client that lists it keeps
    // it until then, and nobody new is told about it. The entry is refreshed only if already held.
    const expired = isExpired(this.options.wall(), row.lastActiveAt, this.options.ttlMs);
    if (expired && !this.index.get(id)) return;
    const entry = entryOf(row);
    const before = this.index.get(id);
    if (before && sameEntry(before, entry)) return;
    this.index.add(entry);
    if (before) this.markDirty(before.cell);
    this.markDirty(this.index.get(id)!.cell);
    if (before && !expired && before.revision !== entry.revision) this.pushProfile(row);
  }

  // A listed sleeper's name or look changed: the clients that list it are sent the new PROFILE
  // once (the next refresh at the same revision finds the index already current and sends nothing).
  private pushProfile(row: CharacterRow): void {
    const message = this.options.profileOf?.(row);
    if (!message) return;
    for (const sub of this.subs.values()) {
      for (const state of sub.cells.values()) {
        if (state.known.sleepers.some((s) => s.id === row.id)) {
          sub.session.queue(message);
          break;
        }
      }
    }
  }

  // Resends the cells whose content changed and whose 10 s have passed.
  tick(): void {
    const mono = this.options.mono();
    for (const sub of this.subs.values()) {
      for (const cell of [...sub.cells.keys()].sort((a, b) => a - b)) {
        const state = sub.cells.get(cell)!;
        if (!state.dirty) continue;
        const built = this.build(sub.playerKey, cell, state.known.sleepers);
        if (sameListing(built, state.known)) {
          state.dirty = false;
        } else if (mono - state.sentAt >= CELL_RESEND_MS) {
          this.send(sub, cell, state, built);
        }
      }
    }
  }

  private centerOf(viewer: Viewer): number {
    const { x, z } = viewer.validator.authority;
    return cellOf(x, z);
  }

  private build(owner: string, cell: number, records: readonly Sleeper[] = []): CellListing {
    const wall = this.options.wall();
    const known = new Set(records.map((r) => r.id));
    const expired = (entry: IndexedSleeper) =>
      isExpired(wall, entry.lastActiveAt, this.options.ttlMs);
    // The client knows an expired sleeper until the purge forgets it, wherever it now stands and
    // whatever its row has become: the record as last sent (it was encodable then) is kept whenever
    // the current row is in another cell or can no longer be encoded.
    const stale: IndexedSleeper[] = [];
    for (const record of records) {
      const entry = this.index.get(record.id);
      if (!entry || !expired(entry)) continue;
      if (entry.cell === cell && this.encodable(entry)) continue;
      stale.push({ ...entry, ...record, cell });
    }
    return this.index.list(
      cell,
      owner,
      (entry) => this.encodable(entry) && (known.has(entry.id) || !expired(entry)),
      (entry) => known.has(entry.id) && expired(entry),
      stale,
    );
  }

  // A row whose id or revision the wire cannot carry is left out (it is not overflow) and logged
  // once; building a CELL must never throw, or one bad row would break every neighbour's join.
  private encodable(entry: IndexedSleeper): boolean {
    if (isVarint(entry.id) && isVarint(entry.revision)) return true;
    if (!this.reported.has(entry.id)) {
      this.reported.add(entry.id);
      this.options.log?.(
        `interest: character ${entry.id} (revision ${entry.revision}) cannot be encoded and is left out of every CELL`,
      );
    }
    return false;
  }

  private subscribe(sub: Subscription, cell: number): void {
    const state: CellState = {
      known: { sleepers: [], overflow: 0 },
      sentAt: this.options.mono(),
      dirty: false,
    };
    sub.cells.set(cell, state);
    this.send(sub, cell, state, this.build(sub.playerKey, cell));
  }

  private send(sub: Subscription, cell: number, state: CellState, listing: CellListing): void {
    const message: ServerMessage = {
      type: 'CELL',
      cell,
      overflow: listing.overflow,
      sleepers: listing.sleepers,
    };
    sub.session.queue(message);
    state.known = listing;
    state.sentAt = this.options.mono();
    state.dirty = false;
  }

  private markDirty(cell: number): void {
    for (const sub of this.subs.values()) {
      const state = sub.cells.get(cell);
      if (state) state.dirty = true;
    }
  }

  // Takes a sleeper out of the index and tells every client that was listing it: one FORGET per
  // session, even when the sleeper is held in two cells (it moved while the old CELL was throttled).
  private remove(id: number, reason: number, announce = true): void {
    const removed = this.index.remove(id);
    for (const sub of this.subs.values()) {
      let told = false;
      for (const state of sub.cells.values()) {
        if (!state.known.sleepers.some((s) => s.id === id)) continue;
        if (announce && !told) {
          sub.session.queue({ type: 'FORGET', id, reason });
          told = true;
        }
        state.known = {
          overflow: state.known.overflow,
          sleepers: state.known.sleepers.filter((s) => s.id !== id),
        };
        state.dirty = true;
      }
    }
    if (removed) this.markDirty(removed.cell);
  }
}
