// The development-only inspection surface the browser tests read (`window.__stansworld`). It is
// installed only behind `import.meta.env.DEV`, so a production bundle has none of it. The snapshot
// is a pure function of plain values, so reading it never changes the client.
export interface SnapshotInput {
  state: { kind: string; cause?: string };
  slot: number;
  own: { x: number; z: number; heading: number; state: number } | undefined;
  remotes: readonly {
    slot: number;
    id: number;
    pose: { x: number; z: number; heading: number; state: number };
  }[];
  sleepers: readonly { id: number; mx: number; mz: number }[];
  profileName(id: number): string | undefined;
  profiles: readonly { id: number; revision: number; name: string; appearance: Uint8Array }[];
  counters: Counters;
}

export interface Counters {
  connects: number;
  framesSent: number;
  framesReceived: number;
  bytesSent: number;
  bytesReceived: number;
  corrections: number;
  rejects: number;
  faults: number;
}

export const emptyCounters = (): Counters => ({
  connects: 0,
  framesSent: 0,
  framesReceived: 0,
  bytesSent: 0,
  bytesReceived: 0,
  corrections: 0,
  rejects: 0,
  faults: 0,
});

export interface Snapshot {
  state: string;
  cause: string | null;
  slot: number;
  own: { x: number; z: number; heading: number; motion: number } | null;
  remotes: {
    slot: number;
    id: number;
    name: string | null;
    x: number;
    z: number;
    heading: number;
    motion: number;
  }[];
  sleepers: { id: number; name: string | null; x: number; z: number }[];
  profiles: { id: number; revision: number; name: string; appearance: string }[];
  counters: Counters;
}

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export function snapshot(input: SnapshotInput): Snapshot {
  const { own } = input;
  return {
    state: input.state.kind,
    cause: input.state.cause ?? null,
    slot: input.slot,
    own: own ? { x: own.x, z: own.z, heading: own.heading, motion: own.state } : null,
    remotes: input.remotes.map((r) => ({
      slot: r.slot,
      id: r.id,
      name: input.profileName(r.id) ?? null,
      x: r.pose.x,
      z: r.pose.z,
      heading: r.pose.heading,
      motion: r.pose.state,
    })),
    sleepers: input.sleepers.map((s) => ({
      id: s.id,
      name: input.profileName(s.id) ?? null,
      x: s.mx,
      z: s.mz,
    })),
    profiles: [...input.profiles]
      .sort((a, b) => a.id - b.id)
      .map((p) => ({
        id: p.id,
        revision: p.revision,
        name: p.name,
        appearance: toHex(p.appearance),
      })),
    counters: { ...input.counters },
  };
}

// Counts frames and bytes of a socket. Received frames are counted by a listener of its own, so the
// client's `onmessage` is untouched.
export interface CountableSocket {
  send(data: Uint8Array): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

export function countingSocket<T extends CountableSocket>(socket: T, counters: Counters): T {
  const send = socket.send.bind(socket);
  socket.send = (data: Uint8Array) => {
    counters.framesSent++;
    counters.bytesSent += data.byteLength;
    send(data);
  };
  socket.addEventListener('message', (event) => {
    counters.framesReceived++;
    const { data } = event;
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      counters.bytesReceived += data.byteLength;
    }
  });
  return socket;
}
