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
    profiles: [] as { id: number; revision: number; name: string; appearance: Uint8Array }[],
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
      profiles: [],
      counters: { ...emptyCounters(), connects: 2 },
    });
  });

  it('lists the profile cache by id with the revision, the name and the look as 48 hex characters', () => {
    const look = (fill: number) => new Uint8Array(24).fill(fill);
    const snap = snapshot({
      ...input,
      profiles: [
        { id: 30, revision: 2, name: 'Zed', appearance: look(0xab) },
        {
          id: 4,
          revision: 7,
          name: 'Amy',
          appearance: Uint8Array.from({ length: 24 }, (_, i) => i),
        },
      ],
    });
    expect(snap.profiles).toEqual([
      {
        id: 4,
        revision: 7,
        name: 'Amy',
        appearance: '000102030405060708090a0b0c0d0e0f1011121314151617',
      },
      { id: 30, revision: 2, name: 'Zed', appearance: 'ab'.repeat(24) },
    ]);
    expect(snap.profiles.every((p) => /^[0-9a-f]{48}$/.test(p.appearance))).toBe(true);
  });

  it('hands out copies: changing the snapshot changes nothing in the cache it was read from', () => {
    const a = { id: 9, revision: 7, name: 'Amy', appearance: new Uint8Array(24).fill(1) };
    const b = { id: 4, revision: 1, name: 'Bo', appearance: new Uint8Array(24).fill(2) };
    const profiles = [a, b];
    const snap = snapshot({ ...input, profiles });
    expect(snap.profiles.map((p) => p.id)).toEqual([4, 9]);
    expect(profiles.map((p) => p.id)).toEqual([9, 4]);
    snap.profiles[1].name = 'changed';
    snap.profiles[1].revision = 99;
    snap.profiles.pop();
    expect(a).toMatchObject({ name: 'Amy', revision: 7 });
    expect(snapshot({ ...input, profiles }).profiles[1]).toMatchObject({
      name: 'Amy',
      revision: 7,
    });
    // the look is text, cut from the bytes at that moment
    a.appearance[0] = 200;
    expect(snapshot({ ...input, profiles }).profiles[1].appearance.slice(0, 4)).toBe('c801');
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
