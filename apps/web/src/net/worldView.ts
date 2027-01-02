import { cellIndex, dequantise, type ServerMessage, type Sleeper } from '@stansworld/protocol';
import {
  blendPose,
  pushSnapshot,
  sampleAt,
  stampToServerMs,
  type Pose,
  type SampleMode,
  type Snapshot,
} from './interpolation';
import { DRAWN_SLEEPERS } from './constants';
import { ProfileCache, type Wanted } from './profiles';

export interface CellState {
  sleepers: Map<number, Sleeper>;
  overflow: number;
  // Order in which cells were last written, to pick the newer of two records of one sleeper.
  seq: number;
}

export interface RemotePlayer {
  slot: number;
  id: number;
  revision: number;
  snapshots: Snapshot[];
  drawn: Pose | undefined;
}

export interface DrawnRemote {
  slot: number;
  id: number;
  pose: Pose;
  mode: SampleMode;
  snapped: boolean;
}

export interface SleeperView extends Sleeper {
  // Metres, from the wire's u16 steps.
  mx: number;
  mz: number;
}

const floorTick = (t: number): number => Math.floor(t / 100) * 100;

// What the client knows of the world around it: known cells with their sleepers, awake players by
// slot, and the profile cache. It is the client's half of CELL (replaces a cell), CELL_DROP,
// ENTER, LEAVE, UPDATE, SLEEP, FORGET and PROFILE. `clear()` runs at WELCOME: a session starts
// from nothing and the server's resend rebuilds everything.
export class WorldView {
  readonly cells = new Map<number, CellState>();
  readonly players = new Map<number, RemotePlayer>();
  readonly profiles = new ProfileCache();
  private seq = 0;
  // Slots whose only snapshot is the one made at ENTER.
  private readonly provisional = new Set<number>();

  // Forgets every cell and player (the profile cache is keyed by revision and stays valid).
  clear(): void {
    this.cells.clear();
    this.players.clear();
    this.provisional.clear();
  }

  // Applies one world message; `serverNowMs` is the synchronised server time of its arrival.
  // Messages of the session itself (WELCOME, CORRECT, REJECT, PONG, BYE) are not the view's.
  apply(message: ServerMessage, serverNowMs: number): void {
    switch (message.type) {
      case 'CELL':
        this.cells.set(message.cell, {
          sleepers: new Map(message.sleepers.map((s) => [s.id, s])),
          overflow: message.overflow,
          seq: ++this.seq,
        });
        return;
      case 'CELL_DROP':
        this.cells.delete(message.cell);
        return;
      case 'ENTER': {
        for (const [slot, player] of this.players) {
          if (player.id === message.id && slot !== message.slot) this.players.delete(slot);
        }
        this.removeSleeper(message.id);
        this.players.set(message.slot, {
          slot: message.slot,
          id: message.id,
          revision: message.revision,
          snapshots: [
            {
              t: floorTick(serverNowMs),
              x: dequantise(message.x),
              z: dequantise(message.z),
              heading: message.heading,
              state: message.state,
            },
          ],
          drawn: undefined,
        });
        this.provisional.add(message.slot);
        return;
      }
      case 'LEAVE':
        this.players.delete(message.slot);
        return;
      case 'UPDATE': {
        const t = stampToServerMs(serverNowMs, message.tick);
        for (const mover of message.movers) {
          const player = this.players.get(mover.slot);
          if (!player) continue;
          // The ENTER snapshot is stamped with its arrival and may be newer than the first
          // UPDATE's tick: the first stamped position replaces it.
          if (this.provisional.delete(mover.slot)) player.snapshots.length = 0;
          pushSnapshot(player.snapshots, {
            t,
            x: dequantise(mover.x),
            z: dequantise(mover.z),
            heading: mover.heading,
            state: mover.state,
          });
        }
        return;
      }
      case 'SLEEP': {
        const player = this.players.get(message.slot);
        if (!player) return;
        this.players.delete(message.slot);
        const cell = this.cells.get(cellIndex(message.x, message.z));
        if (!cell) return;
        cell.sleepers.set(player.id, {
          id: player.id,
          x: message.x,
          z: message.z,
          heading: message.heading,
          revision: player.revision,
        });
        cell.seq = ++this.seq;
        return;
      }
      case 'FORGET':
        this.removeSleeper(message.id);
        return;
      case 'PROFILE':
        this.profiles.store({
          id: message.id,
          revision: message.revision,
          name: message.name,
          appearance: message.appearance,
        });
        for (const player of this.players.values()) {
          if (player.id === message.id && message.revision > player.revision) {
            player.revision = message.revision;
          }
        }
        return;
      default:
        return;
    }
  }

  private removeSleeper(id: number): void {
    for (const cell of this.cells.values()) cell.sleepers.delete(id);
  }

  // Sleepers beyond the cap of the listed cells, for the "+N sleeping" markers.
  get overflowSleeping(): number {
    let total = 0;
    for (const cell of this.cells.values()) total += cell.overflow;
    return total;
  }

  // Every known sleeper once; when two cells list one (it moved), the more recently written cell
  // wins.
  sleepers(): SleeperView[] {
    const byId = new Map<number, { s: Sleeper; seq: number }>();
    for (const cell of this.cells.values()) {
      for (const s of cell.sleepers.values()) {
        const held = byId.get(s.id);
        if (!held || cell.seq > held.seq) byId.set(s.id, { s, seq: cell.seq });
      }
    }
    return [...byId.values()].map(({ s }) => ({ ...s, mx: dequantise(s.x), mz: dequantise(s.z) }));
  }

  // The nearest `count` sleepers to (x, z), nearest first, ties by id.
  nearestSleepers(x: number, z: number, count = DRAWN_SLEEPERS): SleeperView[] {
    return this.sleepers()
      .map((s) => ({ s, d: Math.hypot(s.mx - x, s.mz - z) }))
      .sort((a, b) => a.d - b.d || a.s.id - b.s.id)
      .slice(0, count)
      .map(({ s }) => s);
  }

  // Awake players within `range` metres of (x, z), by the position they were last reported at,
  // nearest first.
  awakeInRange(x: number, z: number, range: number): RemotePlayer[] {
    return [...this.players.values()]
      .map((p) => {
        const last = p.snapshots[p.snapshots.length - 1];
        return { p, d: Math.hypot(last.x - x, last.z - z) };
      })
      .filter(({ d }) => d <= range)
      .sort((a, b) => a.d - b.d || a.p.slot - b.p.slot)
      .map(({ p }) => p);
  }

  // What is drawn, in the order profiles are wanted: awake players in range, then the nearest
  // sleepers.
  wantedProfiles(x: number, z: number, range: number): Wanted[] {
    const wanted: Wanted[] = this.awakeInRange(x, z, range).map((p) => ({
      id: p.id,
      revision: p.revision,
    }));
    for (const s of this.nearestSleepers(x, z)) wanted.push({ id: s.id, revision: s.revision });
    return wanted;
  }

  // Draws every remote player: the target is its snapshot track sampled at `renderTimeMs`, the
  // drawn pose follows it over `dtMs` (and snaps when the error is too large).
  drawRemotes(renderTimeMs: number, dtMs: number): DrawnRemote[] {
    const out: DrawnRemote[] = [];
    for (const player of this.players.values()) {
      const sample = sampleAt(player.snapshots, renderTimeMs);
      if (!sample) continue;
      const { mode, ...target } = sample;
      const { pose, snapped } = blendPose(player.drawn, target, dtMs);
      player.drawn = pose;
      out.push({ slot: player.slot, id: player.id, pose, mode, snapped });
    }
    return out;
  }
}
