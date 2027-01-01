import type { Pressure } from './limits';

export interface FlushResult {
  frames: Uint8Array[];
  pressure: Pressure;
}

// What one socket is owed: the room's frames of the current tick, plus what backpressure held back.
export class Outbound {
  push(frame: Uint8Array): void {
    void frame;
  }

  flush(bufferedAmount: number): FlushResult {
    void bufferedAmount;
    return { frames: [], pressure: 'ok' };
  }

  // Everything owed before the socket closes (lifecycle and the farewell; no held positions).
  drainForClose(): Uint8Array[] {
    return [];
  }

  get retainedBytes(): number {
    return 0;
  }

  get dirtySlots(): number[] {
    return [];
  }
}
