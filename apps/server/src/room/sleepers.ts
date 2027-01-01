import { CELL_SLEEPER_CAP, type Sleeper } from '@stansworld/protocol';
import { cellOf } from './aoi';

// One sleeping character as the room lists it: position in u16 steps, exactly as CELL carries it.
export interface SleeperEntry {
  id: number;
  playerKey: string;
  x: number;
  z: number;
  heading: number;
  revision: number;
  lastActiveAt: number;
}

export interface IndexedSleeper extends SleeperEntry {
  cell: number;
}

export interface CellListing {
  sleepers: Sleeper[];
  overflow: number;
}

// Every sleeper, by id and by cell. Pure data: the room keeps it current on sleep, wake, create,
// delete and forget.
export class SleeperIndex {
  private readonly byId = new Map<number, IndexedSleeper>();
  private readonly byCell = new Map<number, Map<number, IndexedSleeper>>();

  get size(): number {
    return this.byId.size;
  }

  get(id: number): IndexedSleeper | undefined {
    return this.byId.get(id);
  }

  // Adds a sleeper, or replaces it (and moves it to its new cell).
  add(entry: SleeperEntry): IndexedSleeper {
    this.remove(entry.id);
    const indexed = { ...entry, cell: cellOf(entry.x, entry.z) };
    this.byId.set(indexed.id, indexed);
    let cell = this.byCell.get(indexed.cell);
    if (!cell) this.byCell.set(indexed.cell, (cell = new Map()));
    cell.set(indexed.id, indexed);
    return indexed;
  }

  remove(id: number): IndexedSleeper | undefined {
    const found = this.byId.get(id);
    if (!found) return undefined;
    this.byId.delete(id);
    const cell = this.byCell.get(found.cell);
    cell?.delete(id);
    if (cell?.size === 0) this.byCell.delete(found.cell);
    return found;
  }

  // What a client of `ownerKey` is told about a cell: its own sleepers first, then ascending id,
  // at most K of the visible ones, with the number left out. The cap is hard for everyone.
  list(cell: number, ownerKey: string, visible: (entry: IndexedSleeper) => boolean): CellListing {
    const own: IndexedSleeper[] = [];
    const rest: IndexedSleeper[] = [];
    for (const entry of this.byCell.get(cell)?.values() ?? []) {
      if (!visible(entry)) continue;
      (entry.playerKey === ownerKey ? own : rest).push(entry);
    }
    const byId = (a: IndexedSleeper, b: IndexedSleeper) => a.id - b.id;
    const ordered = [...own.sort(byId), ...rest.sort(byId)];
    return {
      sleepers: ordered.slice(0, CELL_SLEEPER_CAP).map((e) => ({
        id: e.id,
        x: e.x,
        z: e.z,
        heading: e.heading,
        revision: e.revision,
      })),
      overflow: Math.max(0, ordered.length - CELL_SLEEPER_CAP),
    };
  }
}
