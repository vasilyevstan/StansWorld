import {
  cellIndex,
  type Mover,
  type Sleeper,
  type ServerMessage,
  dequantise,
} from '@stansworld/protocol';

export interface KnownPlayer extends Mover {
  id: number;
  revision: number;
}

export interface KnownProfile {
  revision: number;
  name: string;
}

// At most this many sleepers are drawn as characters; the client asks for the looks of those and
// of every awake player in range (plan section 6: at most 71 profiles).
export const DRAWN_SLEEPERS = 40;

// What a client knows of the world. A WELCOME starts a session: everything known is dropped and
// rebuilt from the CELL and ENTER resend that follows it. The M2b client reuses this rule.
export class BotWorld {
  readonly cells = new Map<number, Sleeper[]>();
  readonly players = new Map<number, KnownPlayer>();
  readonly profiles = new Map<number, KnownProfile>();
  // Ids a PROFILE_REQ was sent for, until their PROFILE arrives (so none is asked for twice).
  readonly requested = new Set<number>();
  // UPDATE records for a slot no ENTER announced (a protocol bug if it ever happens).
  unknownSlotRecords = 0;
  sessions = 0;

  reset(): void {
    this.cells.clear();
    this.players.clear();
    this.profiles.clear();
    this.requested.clear();
    this.unknownSlotRecords = 0;
    this.sessions += 1;
  }

  get sleeperCount(): number {
    let n = 0;
    for (const list of this.cells.values()) n += list.length;
    return n;
  }

  apply(message: ServerMessage): void {
    switch (message.type) {
      case 'WELCOME':
        this.reset();
        break;
      case 'CELL':
        this.cells.set(message.cell, message.sleepers);
        break;
      case 'CELL_DROP':
        this.cells.delete(message.cell);
        break;
      case 'ENTER':
        this.players.set(message.slot, { ...message });
        break;
      case 'LEAVE':
        this.players.delete(message.slot);
        break;
      case 'UPDATE':
        for (const mover of message.movers) {
          const known = this.players.get(mover.slot);
          if (known) Object.assign(known, mover);
          else this.unknownSlotRecords += 1;
        }
        break;
      case 'SLEEP': {
        const known = this.players.get(message.slot);
        if (!known) break;
        this.players.delete(message.slot);
        const cell = cellIndex(message.x, message.z);
        const list = this.cells.get(cell) ?? [];
        list.push({
          id: known.id,
          x: message.x,
          z: message.z,
          heading: message.heading,
          revision: known.revision,
        });
        this.cells.set(cell, list);
        break;
      }
      case 'FORGET':
        for (const [cell, list] of this.cells) {
          const kept = list.filter((s) => s.id !== message.id);
          if (kept.length !== list.length) this.cells.set(cell, kept);
        }
        break;
      case 'PROFILE':
        this.profiles.set(message.id, { revision: message.revision, name: message.name });
        this.requested.delete(message.id);
        break;
      default:
        break;
    }
  }

  // The ids whose looks this client draws and does not hold at the revision it was told: every
  // awake player in range and the DRAWN_SLEEPERS nearest sleepers to (x, z) in steps.
  missingProfiles(x: number, z: number): number[] {
    const wanted: { id: number; revision: number }[] = [];
    for (const player of this.players.values()) wanted.push(player);
    const sleepers = [...this.cells.values()]
      .flat()
      .map((s) => ({ s, d: Math.hypot(s.x - x, s.z - z) }))
      .sort((a, b) => a.d - b.d || a.s.id - b.s.id)
      .slice(0, DRAWN_SLEEPERS)
      .map(({ s }) => s);
    wanted.push(...sleepers);
    return wanted
      .filter((w) => this.profiles.get(w.id)?.revision !== w.revision && !this.requested.has(w.id))
      .map((w) => w.id);
  }

  positionOf(slot: number): { x: number; z: number } | undefined {
    const p = this.players.get(slot);
    return p ? { x: dequantise(p.x), z: dequantise(p.z) } : undefined;
  }
}
