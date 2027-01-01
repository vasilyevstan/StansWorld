import { describe, expect, it } from 'vitest';
import {
  decodeServerFrame,
  encodeServerFrame,
  SERVER_FRAME_MAX_BYTES,
  type ServerMessage,
} from '@stansworld/protocol';
import { HARD_BUFFER_BYTES, SOFT_BUFFER_BYTES } from './limits';
import { Outbound } from './outbound';

const pong = (t: number): ServerMessage => ({ type: 'PONG', t, serverTime: 1_000 + t });
const update = (tick: number, ...slots: [number, number][]): ServerMessage => ({
  type: 'UPDATE',
  tick,
  movers: slots.map(([slot, x]) => ({ slot, x, z: 2_000, heading: 3, state: 1 })),
});
const enter = (slot: number, x: number): ServerMessage => ({
  type: 'ENTER',
  slot,
  id: 1_000 + slot,
  x,
  z: 2_000,
  heading: 0,
  state: 1,
  revision: 1,
});
const leave = (slot: number): ServerMessage => ({ type: 'LEAVE', slot, reason: 0 });
const bye = (): ServerMessage => ({ type: 'BYE', reason: 3 });
const bigCell = (n: number): ServerMessage => ({
  type: 'CELL',
  cell: n % 256,
  overflow: 0,
  sleepers: Array.from({ length: 48 }, (_, i) => ({
    id: 1 + i,
    x: 100 + i,
    z: 200 + i,
    heading: i,
    revision: 1,
  })),
});

const frameOf = (...m: ServerMessage[]) => encodeServerFrame(m);
const decodeAll = (frames: Uint8Array[]) => frames.flatMap((f) => decodeServerFrame(f));
const SOFT = SOFT_BUFFER_BYTES + 1;

function outbound(...pushes: ServerMessage[][]): Outbound {
  const out = new Outbound();
  for (const m of pushes) out.push(frameOf(...m));
  return out;
}

describe('tick framing', () => {
  it('sends the room frames of a tick as one frame: their bytes, back to back', () => {
    const a = frameOf(pong(1));
    const b = frameOf(pong(2), pong(3));
    const out = new Outbound();
    out.push(a);
    out.push(b);
    const { frames, pressure } = out.flush(0);
    expect(pressure).toBe('ok');
    expect(frames).toHaveLength(1);
    expect(Buffer.from(frames[0]).equals(Buffer.concat([a, b]))).toBe(true);
    expect(decodeServerFrame(frames[0])).toEqual([pong(1), pong(2), pong(3)]);
  });

  it('sends nothing for a tick that produced nothing, and nothing twice', () => {
    const out = outbound([pong(1)]);
    expect(out.flush(0).frames).toHaveLength(1);
    expect(out.flush(0).frames).toEqual([]);
    expect(new Outbound().flush(0).frames).toEqual([]);
  });

  it('splits only when a tick owes more than 65,535 bytes, between whole room frames', () => {
    const big = Array.from({ length: 50 }, (_, i) => bigCell(i));
    const out = outbound(big, big, big, big, big);
    const total = 5 * frameOf(...big).length;
    expect(total).toBeGreaterThan(SERVER_FRAME_MAX_BYTES);
    expect(total).toBeLessThanOrEqual(2 * SERVER_FRAME_MAX_BYTES);
    const { frames } = out.flush(0);
    expect(frames).toHaveLength(2);
    for (const f of frames) expect(f.length).toBeLessThanOrEqual(SERVER_FRAME_MAX_BYTES);
    expect(decodeAll(frames)).toEqual([...big, ...big, ...big, ...big, ...big]);
  });

  it('a frame of exactly 65,535 bytes stays one frame', () => {
    const one = frameOf(bigCell(0)); // one CELL
    const count = Math.floor(SERVER_FRAME_MAX_BYTES / one.length);
    const out = new Outbound();
    for (let i = 0; i < count; i++) out.push(one);
    expect(out.flush(0).frames).toHaveLength(1);
    const over = new Outbound();
    for (let i = 0; i < count + 1; i++) over.push(one);
    expect(over.flush(0).frames).toHaveLength(2);
  });
  it('whole messages summing to exactly 65,535 bytes are one frame, to 65,536 two frames split between messages', () => {
    // FORGET is 3 bytes and an empty CELL 4 bytes: with big CELLs they make up any total.
    const forget = (id: number): ServerMessage => ({ type: 'FORGET', id, reason: 0 });
    const empty = (cell: number): ServerMessage => ({
      type: 'CELL',
      cell,
      overflow: 0,
      sleepers: [],
    });
    const sized = (total: number): ServerMessage[] => {
      const cell = bigCell(0);
      const messages: ServerMessage[] = [];
      let left = total;
      while (left > 2 * frameOf(cell).length) {
        messages.push(cell);
        left -= frameOf(cell).length;
      }
      const fillers = left % 3;
      for (let i = 0; i < fillers; i++) {
        messages.push(empty(i));
        left -= 4;
      }
      while (left > 0) {
        messages.push(forget(1));
        left -= 3;
      }
      return messages;
    };
    const drained = (messages: ServerMessage[]) => {
      const out = new Outbound();
      for (const m of messages) out.push(frameOf(m));
      expect(out.flush(SOFT).frames).toEqual([]); // held: the reader is congested
      return out.flush(0).frames;
    };
    const exact = sized(SERVER_FRAME_MAX_BYTES);
    expect(exact.reduce((sum, m) => sum + frameOf(m).length, 0)).toBe(SERVER_FRAME_MAX_BYTES);
    const one = drained(exact);
    expect(one).toHaveLength(1);
    expect(one[0].length).toBe(SERVER_FRAME_MAX_BYTES);
    expect(decodeAll(one)).toEqual(exact);

    const over = sized(SERVER_FRAME_MAX_BYTES + 1);
    expect(over.reduce((sum, m) => sum + frameOf(m).length, 0)).toBe(SERVER_FRAME_MAX_BYTES + 1);
    const two = drained(over);
    expect(two).toHaveLength(2);
    for (const f of two) expect(f.length).toBeLessThanOrEqual(SERVER_FRAME_MAX_BYTES);
    expect(two[0].length + two[1].length).toBe(SERVER_FRAME_MAX_BYTES + 1);
    expect(decodeAll(two)).toEqual(over);
  });
});

describe('backpressure', () => {
  it('sends positions as usual at 16 KiB and holds them above', () => {
    const at = outbound([update(1, [1, 10])]);
    expect(at.flush(SOFT_BUFFER_BYTES).frames).toHaveLength(1);
    const above = outbound([update(1, [1, 10])]);
    const held = above.flush(SOFT);
    expect(held.frames).toEqual([]);
    expect(held.pressure).toBe('congested');
    expect(above.dirtySlots).toEqual([1]);
  });

  it('at exactly 16 KiB a tick over the frame limit still keeps positions in order, above it does not', () => {
    const big = Array.from({ length: 50 }, (_, i) => bigCell(i));
    const mixed = () => outbound([update(1, [1, 10])], big, big, big, big, big);
    const at = decodeAll(mixed().flush(SOFT_BUFFER_BYTES).frames);
    expect(at[0]).toMatchObject({ type: 'UPDATE' });
    expect(at).toHaveLength(251);
    const above = decodeAll(mixed().flush(SOFT).frames);
    expect(above).toEqual([]);
  });

  it('keeps every other record, in order, and counts its bytes', () => {
    const out = outbound([pong(1), update(1, [1, 10]), pong(2)]);
    expect(out.flush(SOFT).frames).toEqual([]);
    expect(out.retainedBytes).toBe(frameOf(pong(1)).length + frameOf(pong(2)).length);
    const drained = decodeAll(out.flush(0).frames);
    expect(drained.filter((m) => m.type === 'PONG')).toEqual([pong(1), pong(2)]);
  });

  it('after the drain sends lifecycle records first, then one current position per slot', () => {
    const out = new Outbound();
    out.push(frameOf(update(1, [1, 100]), pong(1)));
    out.push(frameOf(update(2, [1, 200], [2, 300])));
    expect(out.flush(SOFT).frames).toEqual([]);
    out.push(frameOf(update(3, [1, 400])));
    expect(out.dirtySlots.sort()).toEqual([1, 2]);
    const sent = decodeAll(out.flush(0).frames);
    expect(sent).toEqual([pong(1), update(2, [2, 300]), update(3, [1, 400])]);
  });

  it('clears the dirty set once the positions went out', () => {
    const out = outbound([update(1, [1, 100]), update(2, [2, 200])]);
    out.flush(SOFT);
    expect(out.dirtySlots.sort()).toEqual([1, 2]);
    expect(out.flush(0).frames).toHaveLength(1);
    expect(out.dirtySlots).toEqual([]);
    expect(out.flush(0).frames).toEqual([]);
    expect(out.retainedBytes).toBe(0);
  });

  it('a slot that left is not resent at its old position to whoever reuses it', () => {
    const out = outbound([update(1, [5, 100])], [leave(5)], [enter(5, 900)]);
    expect(out.flush(SOFT).frames).toEqual([]);
    expect(out.dirtySlots).toEqual([]);
    const sent = decodeAll(out.flush(0).frames);
    expect(sent).toEqual([leave(5), enter(5, 900)]);
  });

  it('a position sent after the reuse is kept, after the lifecycle records', () => {
    const out = outbound([update(1, [5, 100])], [leave(5)], [enter(5, 900)], [update(2, [5, 901])]);
    out.flush(SOFT);
    expect(decodeAll(out.flush(0).frames)).toEqual([leave(5), enter(5, 900), update(2, [5, 901])]);
  });

  it('an ENTER alone clears the slot, and so does SLEEP, and both are still sent', () => {
    const out = outbound([update(1, [6, 100])], [enter(6, 950)]);
    out.flush(SOFT);
    expect(out.dirtySlots).toEqual([]);
    expect(decodeAll(out.flush(0).frames)).toEqual([enter(6, 950)]);
    const sleeping = outbound(
      [update(1, [7, 100])],
      [{ type: 'SLEEP', slot: 7, x: 1, z: 2, heading: 3 }],
    );
    sleeping.flush(SOFT);
    expect(sleeping.dirtySlots).toEqual([]);
    expect(decodeAll(sleeping.flush(0).frames)).toEqual([
      { type: 'SLEEP', slot: 7, x: 1, z: 2, heading: 3 },
    ]);
  });

  it('newer records of a drained tick follow the held ones', () => {
    const out = outbound([pong(1)], [update(1, [1, 10])]);
    out.flush(SOFT);
    out.push(frameOf(pong(2), update(2, [1, 20])));
    expect(decodeAll(out.flush(0).frames)).toEqual([pong(1), pong(2), update(2, [1, 20])]);
  });

  it('holds at exactly 256 KiB pending and terminates one byte above', () => {
    const out = new Outbound();
    for (let i = 0; i < 200; i++) out.push(frameOf(pong(i)));
    out.flush(SOFT);
    const held = out.retainedBytes;
    let expected = 0;
    for (let i = 0; i < 200; i++) expected += frameOf(pong(i)).length;
    expect(held).toBe(expected);
    expect(out.flush(HARD_BUFFER_BYTES - held).pressure).toBe('congested');
    expect(out.flush(HARD_BUFFER_BYTES - held + 1).pressure).toBe('terminate');
  });

  it('counts held records towards the cut: enough of them terminate a socket at 16 KiB', () => {
    const out = new Outbound();
    const unit = frameOf(pong(1)).length;
    const n = Math.floor((HARD_BUFFER_BYTES - SOFT) / unit) + 2;
    for (let i = 0; i < n; i++) out.push(frameOf(pong(i)));
    expect(out.flush(SOFT).pressure).toBe('terminate');
  });
});

describe('closing', () => {
  it('delivers what is pending, the farewell last, as one frame', () => {
    const out = outbound([pong(1)], [bye()]);
    const frames = out.drainForClose();
    expect(frames).toHaveLength(1);
    expect(decodeAll(frames)).toEqual([pong(1), bye()]);
  });

  it('delivers held lifecycle records and the farewell, and no held positions', () => {
    const out = outbound([pong(1), update(1, [1, 10])]);
    out.flush(SOFT);
    out.push(frameOf(bye()));
    expect(decodeAll(out.drainForClose())).toEqual([pong(1), bye()]);
    expect(out.drainForClose()).toEqual([]);
  });
});
