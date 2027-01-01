import {
  decodeServerFrame,
  encodeServerFrame,
  type Mover,
  type ServerMessage,
} from '@stansworld/protocol';
import { SOFT_BUFFER_BYTES, WS_FRAME_MAX_BYTES, pressure, type Pressure } from './limits';

export interface FlushResult {
  frames: Uint8Array[];
  pressure: Pressure;
}

const sizeOf = (message: ServerMessage): number => encodeServerFrame([message]).length;

// What one socket is owed: the room's frames of the current tick, plus what backpressure held back.
//
// A server frame is its messages back to back, so the room's per-operation frames of a tick are
// joined byte for byte into one WebSocket frame. Only while the socket is congested (or still owes
// held records) are they decoded: position updates become a dirty-slot set (the latest mover per
// slot), everything else is kept in order. After the drain the held records go first (slots are
// reused, so lifecycle must precede positions), then the current positions.
export class Outbound {
  private chunks: Uint8Array[] = [];
  private held: { message: ServerMessage; size: number }[] = [];
  private heldBytes = 0;
  private dirty = new Map<number, { tick: number; mover: Mover }>();

  push(frame: Uint8Array): void {
    this.chunks.push(frame);
  }

  flush(bufferedAmount: number): FlushResult {
    const backlog = this.held.length > 0 || this.dirty.size > 0;
    if (!backlog && bufferedAmount <= SOFT_BUFFER_BYTES) {
      const total = this.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      if (total <= WS_FRAME_MAX_BYTES) {
        const frames = total === 0 ? [] : [this.join(total)];
        return { frames, pressure: 'ok' };
      }
    }
    const congested = bufferedAmount > SOFT_BUFFER_BYTES;
    this.absorb(congested || backlog);
    const state = pressure(bufferedAmount, this.heldBytes);
    if (state !== 'ok') return { frames: [], pressure: state };
    const messages = this.held.map((entry) => entry.message);
    const byTick = new Map<number, Mover[]>();
    for (const { tick, mover } of this.dirty.values()) {
      const movers = byTick.get(tick) ?? [];
      movers.push(mover);
      byTick.set(tick, movers);
    }
    for (const tick of [...byTick.keys()].sort((a, b) => a - b)) {
      const movers = byTick.get(tick)!.sort((a, b) => a.slot - b.slot);
      messages.push({ type: 'UPDATE', tick, movers });
    }
    this.held = [];
    this.heldBytes = 0;
    this.dirty.clear();
    return { frames: pack(messages), pressure: 'ok' };
  }

  // Everything owed before the socket closes (lifecycle and the farewell; no held positions).
  drainForClose(): Uint8Array[] {
    this.absorb(true);
    const messages = this.held.map((entry) => entry.message);
    this.held = [];
    this.heldBytes = 0;
    this.dirty.clear();
    return pack(messages);
  }

  get retainedBytes(): number {
    return this.heldBytes;
  }

  get dirtySlots(): number[] {
    return [...this.dirty.keys()];
  }

  get pendingFrames(): number {
    return this.chunks.length;
  }

  private join(total: number): Uint8Array {
    if (this.chunks.length === 1) {
      const only = this.chunks[0]!;
      this.chunks = [];
      return only;
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    this.chunks = [];
    return out;
  }

  // Moves the pending chunks into the held list and the dirty set.
  private absorb(positionsAreDirty: boolean): void {
    const chunks = this.chunks;
    this.chunks = [];
    for (const chunk of chunks) {
      for (const message of decodeServerFrame(chunk)) {
        if (message.type === 'UPDATE' && positionsAreDirty) {
          for (const mover of message.movers) {
            this.dirty.set(mover.slot, { tick: message.tick, mover });
          }
          continue;
        }
        if (message.type === 'ENTER' || message.type === 'LEAVE' || message.type === 'SLEEP') {
          this.dirty.delete(message.slot);
        }
        const size = sizeOf(message);
        this.held.push({ message, size });
        this.heldBytes += size;
      }
    }
  }
}

// Whole messages per frame, each frame at most 65,535 bytes.
function pack(messages: ServerMessage[]): Uint8Array[] {
  const frames: Uint8Array[] = [];
  let group: ServerMessage[] = [];
  let bytes = 0;
  for (const message of messages) {
    const size = sizeOf(message);
    if (bytes + size > WS_FRAME_MAX_BYTES && group.length > 0) {
      frames.push(encodeServerFrame(group));
      group = [];
      bytes = 0;
    }
    group.push(message);
    bytes += size;
  }
  if (group.length > 0) frames.push(encodeServerFrame(group));
  return frames;
}
