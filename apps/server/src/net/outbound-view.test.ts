import { describe, expect, it } from 'vitest';
import { encodeServerFrame, type ServerMessage } from '@stansworld/protocol';
import { Outbound } from './outbound';

describe('a tick with one chunk', () => {
  it('flushes exactly that chunk when it is a view into a larger buffer', () => {
    const message: ServerMessage = { type: 'PONG', t: 5, serverTime: 1_000 };
    const bytes = encodeServerFrame([message]);
    const backing = new Uint8Array(bytes.length + 50).fill(0xee);
    backing.set(bytes, 20);
    const view = backing.subarray(20, 20 + bytes.length);
    const outbound = new Outbound();
    outbound.push(view);
    const { frames } = outbound.flush(0);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.length).toBe(bytes.length);
    expect(Array.from(frames[0]!)).toEqual(Array.from(bytes));
    expect(frames[0]!.byteLength).toBe(bytes.length);
  });
});
