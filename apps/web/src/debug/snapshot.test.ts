import { describe, expect, it } from 'vitest';
import { countingSocket, emptyCounters, snapshot, type CountableSocket } from './snapshot';

describe('snapshot', () => {
  const input = {
    state: { kind: 'asleep', cause: 'restart' },
    slot: 3,
    own: { x: 1, z: 2, heading: 64, state: 1 },
    remotes: [{ slot: 5, id: 11, pose: { x: 7, z: 8, heading: 9, state: 2 } }],
    sleepers: [
      { id: 12, mx: 20, mz: 30 },
      { id: 13, mx: 1, mz: 2 },
    ],
    profileName: (id: number) => (id === 11 || id === 12 ? `n${id}` : undefined),
    counters: { ...emptyCounters(), connects: 2 },
  };

  it('renames every field plainly and resolves names from the profile cache', () => {
    expect(snapshot(input)).toEqual({
      state: 'asleep',
      cause: 'restart',
      slot: 3,
      own: { x: 1, z: 2, heading: 64, motion: 1 },
      remotes: [{ slot: 5, id: 11, name: 'n11', x: 7, z: 8, heading: 9, motion: 2 }],
      sleepers: [
        { id: 12, name: 'n12', x: 20, z: 30 },
        { id: 13, name: null, x: 1, z: 2 },
      ],
      counters: { ...emptyCounters(), connects: 2 },
    });
  });

  it('has null for what is not there and copies the counters', () => {
    const snap = snapshot({ ...input, state: { kind: 'title' }, own: undefined });
    expect(snap.cause).toBeNull();
    expect(snap.own).toBeNull();
    snap.counters.connects = 99;
    expect(input.counters.connects).toBe(2);
  });
});

describe('countingSocket', () => {
  it('counts frames and bytes both ways and still delivers every send', () => {
    const sent: Uint8Array[] = [];
    let listener: ((event: { data: unknown }) => void) | undefined;
    const socket: CountableSocket = {
      send: (d) => void sent.push(d),
      addEventListener: (_type, l) => void (listener = l),
    };
    const counters = emptyCounters();
    countingSocket(socket, counters);
    socket.send(new Uint8Array(5));
    socket.send(new Uint8Array(2));
    listener?.({ data: new ArrayBuffer(7) });
    listener?.({ data: new Uint8Array(3) });
    listener?.({ data: 'text' });
    expect(sent.map((d) => d.length)).toEqual([5, 2]);
    expect(counters).toMatchObject({
      framesSent: 2,
      bytesSent: 7,
      framesReceived: 3,
      bytesReceived: 10,
    });
  });
});
