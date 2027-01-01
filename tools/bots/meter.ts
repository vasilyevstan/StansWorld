// What a bot sent and received, frame by frame, stamped with the injected clock. Bytes include the
// WebSocket framing (`wireBytes`); records are counted per message type, and for UPDATE per mover.

export interface UpSample {
  t: number;
  bytes: number;
  type: string;
}

export interface DownSample {
  t: number;
  bytes: number;
  types: string[];
  // Slots of the UPDATE records, and the unwrapped tick stamp of each UPDATE.
  movers: number[];
  ticks: number[];
}

export interface Tally {
  fromMs: number;
  toMs: number;
  up: { bytes: number; frames: number; byType: Record<string, number> };
  down: {
    bytes: number;
    frames: number;
    byType: Record<string, number>;
    // Frames that carry nothing but PONG (the keep-alive answer).
    keepAliveBytes: number;
  };
  moverRecords: Map<number, number>;
  moverTotal: number;
  ticks: number[];
}

const bump = (map: Record<string, number>, key: string, by = 1): void => {
  map[key] = (map[key] ?? 0) + by;
};

export class Meter {
  readonly ups: UpSample[] = [];
  readonly downs: DownSample[] = [];

  up(t: number, bytes: number, type: string): void {
    this.ups.push({ t, bytes, type });
  }

  down(sample: DownSample): void {
    this.downs.push(sample);
  }

  // Everything in [fromMs, toMs): a sample stamped at toMs belongs to the next window.
  tally(fromMs: number, toMs: number): Tally {
    const out: Tally = {
      fromMs,
      toMs,
      up: { bytes: 0, frames: 0, byType: {} },
      down: { bytes: 0, frames: 0, byType: {}, keepAliveBytes: 0 },
      moverRecords: new Map(),
      moverTotal: 0,
      ticks: [],
    };
    for (const s of this.ups) {
      if (s.t < fromMs || s.t >= toMs) continue;
      out.up.bytes += s.bytes;
      out.up.frames += 1;
      bump(out.up.byType, s.type);
    }
    for (const s of this.downs) {
      if (s.t < fromMs || s.t >= toMs) continue;
      out.down.bytes += s.bytes;
      out.down.frames += 1;
      for (const type of s.types) bump(out.down.byType, type);
      if (s.types.length > 0 && s.types.every((type) => type === 'PONG')) {
        out.down.keepAliveBytes += s.bytes;
      }
      for (const slot of s.movers) {
        out.moverRecords.set(slot, (out.moverRecords.get(slot) ?? 0) + 1);
        out.moverTotal += 1;
      }
      out.ticks.push(...s.ticks);
    }
    return out;
  }

  // The last UPDATE tick stamp (unwrapped) received before `t`, if any.
  lastTickBefore(t: number): number | undefined {
    let last: number | undefined;
    for (const s of this.downs) {
      if (s.t >= t) break;
      if (s.ticks.length > 0) last = s.ticks[s.ticks.length - 1];
    }
    return last;
  }

  upBytes(): number {
    return this.ups.reduce((sum, s) => sum + s.bytes, 0);
  }
  downBytes(): number {
    return this.downs.reduce((sum, s) => sum + s.bytes, 0);
  }
}
