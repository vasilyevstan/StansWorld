import { describe, expect, it } from 'vitest';
import {
  CELL_SLEEPER_CAP,
  CLIENT_FRAME_MAX_BYTES,
  CLIENT_OPCODES,
  PROFILE_REQ_MAX,
  ProtocolError,
  SERVER_OPCODES,
  decodeClientFrame,
  decodeClientMessage,
  decodeServerFrame,
  decodeServerMessage,
  encodeClientFrame,
  encodeClientMessage,
  encodeServerFrame,
  encodeServerMessage,
  type ClientMessage,
  type ProtocolErrorCode,
  type ServerMessage,
} from './index';

const VARINTS = [0, 1, 127, 128, 16_383, 16_384, 2_097_151, 2_097_152, 268_435_455];
const VARINT_LENGTHS = [1, 1, 1, 2, 2, 3, 3, 4, 4];
const U48_MAX = 2 ** 48 - 1;

const appearance = (fill = 7) => {
  const code = new Uint8Array(24).fill(fill);
  code.fill(0, 19);
  return code;
};

const code = (fn: () => unknown): ProtocolErrorCode | 'no error' => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProtocolError) return error.code;
    throw error;
  }
  return 'no error';
};

const bytes = (...values: number[]) => Uint8Array.from(values);

function sleeper(id: number, revision = id) {
  return { id, x: 65_535, z: 0, heading: 255, revision };
}

const clientSamples: ClientMessage[] = [
  ...VARINTS.flatMap((id) => [
    { type: 'HELLO', version: 1, characterId: id } as const,
    { type: 'RESUME', version: 255, characterId: id } as const,
  ]),
  { type: 'MOVE', x: 0, z: 0, heading: 0, state: 0 },
  { type: 'MOVE', x: 65_535, z: 65_535, heading: 255, state: 6 },
  { type: 'MOVE', x: 256, z: 255, heading: 128, state: 3 },
  { type: 'HEARTBEAT' },
  { type: 'ACTIVE' },
  { type: 'SLEEP' },
  { type: 'APPEARANCE', code: appearance() },
  { type: 'RENAME', name: 'ab' },
  { type: 'RENAME', name: 'a'.repeat(32) },
  { type: 'RENAME', name: '\u5b57'.repeat(10) + 'ab' },
  { type: 'PROFILE_REQ', ids: [] },
  { type: 'PROFILE_REQ', ids: VARINTS },
  { type: 'PROFILE_REQ', ids: new Array(PROFILE_REQ_MAX).fill(268_435_455) },
  { type: 'PING', t: 0 },
  { type: 'PING', t: 0xffffffff },
];

const welcome = (
  over: Partial<Extract<ServerMessage, { type: 'WELCOME' }>> = {},
): ServerMessage => ({
  type: 'WELCOME',
  version: 1,
  slot: 255,
  epoch: U48_MAX,
  serverTime: 2 ** 32,
  seed: 0xffffffff,
  worldHash: 0xdeadbeef,
  spawnX: 65_535,
  spawnZ: 1,
  spawnHeading: 200,
  tickRate: 10,
  ...over,
});

const serverSamples: ServerMessage[] = [
  welcome(),
  welcome({ slot: 0, epoch: 0, serverTime: 0, seed: 0, worldHash: 0 }),
  { type: 'CELL', cell: 255, overflow: 0, sleepers: [] },
  ...VARINTS.map((n) => ({
    type: 'CELL' as const,
    cell: 17,
    overflow: n,
    sleepers: [sleeper(n, 268_435_455 - n)],
  })),
  {
    type: 'CELL',
    cell: 0,
    overflow: 268_435_455,
    sleepers: Array.from({ length: CELL_SLEEPER_CAP }, (_, i) => sleeper(i + 1)),
  },
  { type: 'CELL_DROP', cell: 0 },
  { type: 'CELL_DROP', cell: 255 },
  ...VARINTS.map((n) => ({
    type: 'ENTER' as const,
    slot: 3,
    id: n,
    x: 65_535,
    z: 0,
    heading: 9,
    state: 5,
    revision: 268_435_455 - n,
  })),
  { type: 'LEAVE', slot: 200, reason: 0 },
  { type: 'UPDATE', tick: 255, movers: [] },
  {
    type: 'UPDATE',
    tick: 0,
    movers: [
      { slot: 0, x: 0, z: 0, heading: 0, state: 0 },
      { slot: 255, x: 65_535, z: 65_535, heading: 255, state: 6 },
    ],
  },
  { type: 'SLEEP', slot: 9, x: 65_535, z: 65_535, heading: 255 },
  ...VARINTS.flatMap((n) =>
    [0, 1, 2].map((reason) => ({ type: 'FORGET' as const, id: n, reason })),
  ),
  ...VARINTS.map((n) => ({
    type: 'PROFILE' as const,
    id: n,
    revision: n,
    name: 'ab',
    appearance: appearance(n & 0x7f),
  })),
  { type: 'PROFILE', id: 1, revision: 2, name: 'a'.repeat(32), appearance: appearance() },
  {
    type: 'PROFILE',
    id: 1,
    revision: 2,
    name: '\u00e9\u5b57\u{1f600}'.repeat(3),
    appearance: appearance(),
  },
  { type: 'CORRECT', x: 65_535, z: 0, heading: 255 },
  ...[0, 1, 2].map((reason) => ({ type: 'REJECT' as const, reason })),
  { type: 'PONG', t: 0xffffffff, serverTime: U48_MAX },
  { type: 'PONG', t: 0, serverTime: 0 },
  ...[0, 1, 2, 3, 4, 5, 6].map((reason) => ({ type: 'BYE' as const, reason })),
];

describe('round trip', () => {
  it('encodes and decodes every client message at boundary values', () => {
    for (const message of clientSamples) {
      expect(decodeClientMessage(encodeClientMessage(message))).toEqual(message);
    }
  });

  it('encodes and decodes every server message at boundary values', () => {
    for (const message of serverSamples) {
      expect(decodeServerMessage(encodeServerMessage(message))).toEqual(message);
    }
  });

  it('covers every message type in both directions', () => {
    expect(new Set(clientSamples.map((m) => m.type))).toEqual(new Set(Object.keys(CLIENT_OPCODES)));
    expect(new Set(serverSamples.map((m) => m.type))).toEqual(new Set(Object.keys(SERVER_OPCODES)));
  });

  it('writes little-endian fields and the documented byte layout', () => {
    expect(
      encodeClientMessage({ type: 'MOVE', x: 0x1234, z: 0xabcd, heading: 7, state: 2 }),
    ).toEqual(bytes(3, 0x34, 0x12, 0xcd, 0xab, 7, 2));
    expect(encodeClientMessage({ type: 'PING', t: 0x04030201 })).toEqual(bytes(10, 1, 2, 3, 4));
    expect(
      encodeServerMessage(welcome({ epoch: 0x060504030201, serverTime: 0 })).slice(3, 9),
    ).toEqual(bytes(1, 2, 3, 4, 5, 6));
    expect(encodeServerMessage({ type: 'PONG', t: 1, serverTime: 0x060504030201 })).toEqual(
      bytes(12, 1, 0, 0, 0, 1, 2, 3, 4, 5, 6),
    );
  });

  it('writes varints in the canonical little-endian base-128 form', () => {
    const lengths = VARINTS.map(
      (id) => encodeClientMessage({ type: 'HELLO', version: 1, characterId: id }).length - 2,
    );
    expect(lengths).toEqual(VARINT_LENGTHS);
    expect(encodeClientMessage({ type: 'HELLO', version: 1, characterId: 128 })).toEqual(
      bytes(1, 1, 0x80, 0x01),
    );
    expect(encodeClientMessage({ type: 'HELLO', version: 1, characterId: 268_435_455 })).toEqual(
      bytes(1, 1, 0xff, 0xff, 0xff, 0x7f),
    );
  });
});

describe('size table (payload bytes including the opcode)', () => {
  const size = (m: ClientMessage) => encodeClientMessage(m).length;
  const ssize = (m: ServerMessage) => encodeServerMessage(m).length;
  const idOfLength = (n: number) => [1, 128, 16_384, 2_097_152][n - 1];

  it('matches the plan for client messages', () => {
    for (const type of ['HELLO', 'RESUME'] as const) {
      expect(size({ type, version: 1, characterId: 0 })).toBe(3);
      expect(size({ type, version: 1, characterId: 268_435_455 })).toBe(6);
    }
    expect(size({ type: 'MOVE', x: 0, z: 0, heading: 0, state: 0 })).toBe(7);
    for (const type of ['HEARTBEAT', 'ACTIVE', 'SLEEP'] as const) expect(size({ type })).toBe(1);
    expect(size({ type: 'APPEARANCE', code: appearance() })).toBe(25);
    expect(size({ type: 'RENAME', name: '' })).toBe(2);
    expect(size({ type: 'RENAME', name: 'ab' })).toBe(4);
    expect(size({ type: 'RENAME', name: 'a'.repeat(32) })).toBe(34);
    expect(size({ type: 'PING', t: 1 })).toBe(5);
    for (let n = 1; n <= PROFILE_REQ_MAX; n++) {
      expect(size({ type: 'PROFILE_REQ', ids: new Array(n).fill(0) })).toBe(2 + n);
      expect(size({ type: 'PROFILE_REQ', ids: new Array(n).fill(268_435_455) })).toBe(2 + 4 * n);
    }
    expect(size({ type: 'PROFILE_REQ', ids: new Array(48).fill(268_435_455) })).toBe(194);
  });

  it('matches the plan for server messages', () => {
    expect(ssize(welcome())).toBe(29);
    expect(ssize({ type: 'CELL_DROP', cell: 1 })).toBe(2);
    expect(ssize({ type: 'LEAVE', slot: 1, reason: 0 })).toBe(3);
    expect(ssize({ type: 'SLEEP', slot: 1, x: 1, z: 1, heading: 1 })).toBe(7);
    expect(ssize({ type: 'CORRECT', x: 1, z: 1, heading: 1 })).toBe(6);
    expect(ssize({ type: 'REJECT', reason: 1 })).toBe(2);
    expect(ssize({ type: 'PONG', t: 1, serverTime: 1 })).toBe(11);
    expect(ssize({ type: 'BYE', reason: 1 })).toBe(2);
    const enter = (id: number, revision: number) =>
      ({ type: 'ENTER', slot: 1, id, x: 1, z: 1, heading: 1, state: 0, revision }) as const;
    expect(ssize(enter(0, 0))).toBe(10);
    expect(ssize(enter(268_435_455, 268_435_455))).toBe(16);
    for (let n = 1; n <= 4; n++) {
      const forget = (reason: number) => ({ type: 'FORGET', id: idOfLength(n), reason }) as const;
      expect(ssize(forget(0))).toBe(2 + n);
    }
    const profile = (id: number, name: string) =>
      ({ type: 'PROFILE', id, revision: id, name, appearance: appearance() }) as const;
    expect(ssize(profile(0, 'ab'))).toBe(30);
    expect(ssize(profile(268_435_455, 'a'.repeat(32)))).toBe(66);
  });

  it('matches the plan for CELL (4 to 7 bytes of header, 7 to 13 per sleeper) and UPDATE', () => {
    const cell = (overflow: number, sleepers: ReturnType<typeof sleeper>[]) =>
      ({ type: 'CELL', cell: 1, overflow, sleepers }) as const;
    expect(ssize(cell(0, []))).toBe(4);
    expect(ssize(cell(268_435_455, []))).toBe(7);
    for (let n = 1; n <= CELL_SLEEPER_CAP; n++) {
      const small = Array.from({ length: n }, () => sleeper(0, 0));
      const large = Array.from({ length: n }, () => sleeper(268_435_455));
      expect(ssize(cell(0, small))).toBe(4 + 7 * n);
      expect(ssize(cell(268_435_455, large))).toBe(7 + 13 * n);
    }
    expect(
      ssize(
        cell(
          268_435_455,
          Array.from({ length: 48 }, () => sleeper(268_435_455)),
        ),
      ),
    ).toBe(631);
    for (const n of [0, 1, 20, 31, 99, 255]) {
      const movers = Array.from({ length: n }, (_, slot) => ({
        slot: slot & 0xff,
        x: 1,
        z: 1,
        heading: 1,
        state: 0,
      }));
      expect(ssize({ type: 'UPDATE', tick: 1, movers })).toBe(3 + 7 * n);
    }
  });
});

describe('frames', () => {
  it('concatenates whole messages and decodes them in order', () => {
    const messages: ClientMessage[] = [
      { type: 'MOVE', x: 1, z: 2, heading: 3, state: 1 },
      { type: 'ACTIVE' },
      { type: 'PROFILE_REQ', ids: [5, 300] },
      { type: 'RENAME', name: 'Stan' },
    ];
    const frame = encodeClientFrame(messages);
    expect(frame).toEqual(Uint8Array.from(messages.flatMap((m) => [...encodeClientMessage(m)])));
    expect(decodeClientFrame(frame)).toEqual(messages);

    const server: ServerMessage[] = [
      welcome(),
      ...serverSamples.slice(-5),
      { type: 'BYE', reason: 6 },
    ];
    expect(decodeServerFrame(encodeServerFrame(server))).toEqual(server);
  });

  it('limits client frames to 256 bytes at decode and encode', () => {
    const fits = Array.from(
      { length: 36 },
      () => ({ type: 'MOVE', x: 0, z: 0, heading: 0, state: 0 }) as const,
    );
    expect(fits.length * 7).toBeLessThanOrEqual(CLIENT_FRAME_MAX_BYTES);
    expect(decodeClientFrame(encodeClientFrame(fits))).toHaveLength(36);
    const exact = new Uint8Array(CLIENT_FRAME_MAX_BYTES).fill(CLIENT_OPCODES.HEARTBEAT);
    expect(decodeClientFrame(exact)).toHaveLength(256);
    expect(code(() => decodeClientFrame(new Uint8Array(257).fill(4)))).toBe('frame_too_large');
    expect(code(() => encodeClientFrame(new Array(257).fill({ type: 'ACTIVE' })))).toBe(
      'frame_too_large',
    );
  });

  it('allows large server frames up to 65,535 bytes only', () => {
    const big = new Uint8Array(65_534).fill(SERVER_OPCODES.CELL_DROP);
    big.forEach((_, i) => {
      if (i % 2 === 1) big[i] = 0;
    });
    expect(decodeServerFrame(big)).toHaveLength(32_767);
    expect(code(() => decodeServerFrame(new Uint8Array(65_536)))).toBe('frame_too_large');
  });

  it('rejects an empty frame, truncation inside a later message and a partial opcode tail', () => {
    expect(code(() => decodeClientFrame(new Uint8Array(0)))).toBe('empty_frame');
    expect(code(() => decodeServerFrame(new Uint8Array(0)))).toBe('empty_frame');
    const frame = encodeClientFrame([{ type: 'ACTIVE' }, { type: 'PING', t: 1 }]);
    expect(code(() => decodeClientFrame(frame.slice(0, -1)))).toBe('truncated');
  });
});

describe('strict decoding', () => {
  it('rejects 5-byte varints, overlong forms and a truncated varint', () => {
    const hello = (...id: number[]) => bytes(1, 1, ...id);
    expect(code(() => decodeClientMessage(hello(0x80, 0x80, 0x80, 0x80, 0x01)))).toBe(
      'varint_too_long',
    );
    expect(code(() => decodeClientMessage(hello(0xff, 0xff, 0xff, 0xff, 0x0f)))).toBe(
      'varint_too_long',
    );
    expect(code(() => decodeClientMessage(hello(0x80, 0x00)))).toBe('varint_noncanonical');
    expect(code(() => decodeClientMessage(hello(0x81, 0x80, 0x00)))).toBe('varint_noncanonical');
    expect(code(() => decodeClientMessage(hello(0xff, 0xff, 0xff, 0x00)))).toBe(
      'varint_noncanonical',
    );
    expect(code(() => decodeClientMessage(hello(0x80)))).toBe('truncated');
    expect(decodeClientMessage(hello(0x80, 0x01))).toMatchObject({ characterId: 128 });
    expect(decodeClientMessage(hello(0xff, 0xff, 0xff, 0x7f))).toMatchObject({
      characterId: 268_435_455,
    });
  });

  it('rejects out-of-range values when encoding', () => {
    const hello = (characterId: number): ClientMessage => ({
      type: 'HELLO',
      version: 1,
      characterId,
    });
    for (const bad of [-1, 268_435_456, 1.5, NaN, Infinity]) {
      expect(code(() => encodeClientMessage(hello(bad)))).toBe('bad_value');
    }
    expect(code(() => encodeServerMessage(welcome({ epoch: 2 ** 48 })))).toBe('bad_value');
    expect(
      code(() => encodeClientMessage({ type: 'MOVE', x: 65_536, z: 0, heading: 0, state: 0 })),
    ).toBe('bad_value');
  });

  it('rejects reserved state bits and the undefined motion 7', () => {
    for (const state of [0x08, 0x10, 0x80, 0xf8, 0x09, 0x07]) {
      expect(code(() => decodeClientMessage(bytes(3, 0, 0, 0, 0, 0, state)))).toBe(
        'reserved_state',
      );
      expect(code(() => encodeClientMessage({ type: 'MOVE', x: 0, z: 0, heading: 0, state }))).toBe(
        'reserved_state',
      );
    }
    expect(code(() => decodeServerMessage(bytes(4, 1, 1, 0, 0, 0, 0, 0, 0x08, 1)))).toBe(
      'reserved_state',
    );
    expect(code(() => decodeServerMessage(bytes(6, 1, 0, 1, 0, 0, 0, 0, 0, 0x40)))).toBe(
      'reserved_state',
    );
  });

  it('rejects reserved and unknown opcodes in both directions', () => {
    for (const op of [240, 241, 255]) {
      expect(code(() => decodeClientMessage(bytes(op)))).toBe('reserved_opcode');
      expect(code(() => decodeServerMessage(bytes(op)))).toBe('reserved_opcode');
    }
    expect(code(() => decodeClientMessage(bytes(0)))).toBe('unknown_opcode');
    expect(code(() => decodeClientMessage(bytes(11)))).toBe('unknown_opcode');
    expect(code(() => decodeClientFrame(bytes(4, 239)))).toBe('unknown_opcode');
    expect(code(() => decodeServerMessage(bytes(0)))).toBe('unknown_opcode');
    expect(code(() => decodeServerMessage(bytes(14)))).toBe('unknown_opcode');
  });

  it('enforces exact lengths: truncation at every byte and trailing bytes', () => {
    for (const message of clientSamples) {
      const data = encodeClientMessage(message);
      for (let cut = 0; cut < data.length; cut++) {
        expect(code(() => decodeClientMessage(data.slice(0, cut)))).toBe('truncated');
      }
      expect(code(() => decodeClientMessage(Uint8Array.from([...data, 0])))).toBe('trailing_bytes');
    }
    for (const message of serverSamples) {
      const data = encodeServerMessage(message);
      for (let cut = 0; cut < data.length; cut++) {
        expect(code(() => decodeServerMessage(data.slice(0, cut)))).toBe('truncated');
      }
      expect(code(() => decodeServerMessage(Uint8Array.from([...data, 0])))).toBe('trailing_bytes');
    }
  });

  it('checks counts: PROFILE_REQ at most 48, CELL at most 48, and ids present for the count', () => {
    expect(code(() => decodeClientMessage(bytes(9, 49, ...new Array(49).fill(1))))).toBe(
      'bad_count',
    );
    expect(code(() => decodeClientMessage(bytes(9, 255)))).toBe('bad_count');
    expect(code(() => decodeClientMessage(bytes(9, 3, 1, 2)))).toBe('truncated');
    expect(code(() => decodeClientMessage(bytes(9, 1, 1, 2)))).toBe('trailing_bytes');
    expect(
      code(() => encodeClientMessage({ type: 'PROFILE_REQ', ids: new Array(49).fill(1) })),
    ).toBe('bad_count');
    expect(code(() => decodeServerMessage(bytes(2, 0, 49, 0)))).toBe('bad_count');
    expect(code(() => decodeServerMessage(bytes(2, 0, 2, 0, 1, 0, 0, 0, 0, 0, 1)))).toBe(
      'truncated',
    );
    expect(code(() => decodeServerMessage(bytes(6, 2, 0, 1, 0, 0, 0, 0, 0, 0)))).toBe('truncated');
    const sleepers = Array.from({ length: 49 }, () => sleeper(1));
    expect(code(() => encodeServerMessage({ type: 'CELL', cell: 0, overflow: 0, sleepers }))).toBe(
      'bad_count',
    );
  });

  it('limits names to 32 bytes of valid UTF-8; RENAME takes 0 to 32, PROFILE 2 to 32', () => {
    expect(code(() => decodeClientMessage(bytes(8, 33, ...new Array(33).fill(97))))).toBe(
      'bad_length',
    );
    expect(decodeClientMessage(bytes(8, 1, 97))).toEqual({ type: 'RENAME', name: 'a' });
    expect(decodeClientMessage(bytes(8, 0))).toEqual({ type: 'RENAME', name: '' });
    expect(encodeClientMessage({ type: 'RENAME', name: '' })).toEqual(bytes(8, 0));
    expect(code(() => decodeClientMessage(bytes(8, 1)))).toBe('truncated');
    expect(code(() => decodeServerMessage(bytes(9, 1, 1, 1, 97, ...new Uint8Array(24))))).toBe(
      'bad_length',
    );
    expect(code(() => encodeClientMessage({ type: 'RENAME', name: 'a'.repeat(33) }))).toBe(
      'bad_length',
    );
    expect(
      code(() =>
        encodeServerMessage({
          type: 'PROFILE',
          id: 1,
          revision: 1,
          name: 'a',
          appearance: appearance(),
        }),
      ),
    ).toBe('bad_length');
    for (const bad of [
      [0xff, 0xfe],
      [0xc0, 0xaf],
      [0xe2, 0x82],
      [0xed, 0xa0, 0x80],
      [0x61, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
    ]) {
      expect(code(() => decodeClientMessage(bytes(8, bad.length, ...bad)))).toBe('bad_utf8');
    }
    const profile = bytes(9, 1, 1, 2, 0xff, 0xfe, ...new Uint8Array(24));
    expect(code(() => decodeServerMessage(profile))).toBe('bad_utf8');
    expect(decodeClientMessage(bytes(8, 4, 0xef, 0xbb, 0xbf, 0x61))).toEqual({
      type: 'RENAME',
      name: '\ufeffa',
    });
  });

  it('never aliases a Buffer input frame in decoded appearance bytes', () => {
    const appearanceFrame = Buffer.from([7, ...appearance()]);
    const decoded = decodeClientMessage(appearanceFrame);
    if (decoded.type !== 'APPEARANCE') throw new Error('wrong type');
    decoded.code.fill(0xee);
    expect([...appearanceFrame.subarray(1)]).toEqual([...appearance()]);

    const profileFrame = Buffer.from([9, 1, 1, 2, 97, 98, ...appearance()]);
    const profile = decodeServerMessage(profileFrame);
    if (profile.type !== 'PROFILE') throw new Error('wrong type');
    profile.appearance.fill(0xee);
    expect([...profileFrame.subarray(6)]).toEqual([...appearance()]);
    const frame = decodeClientFrame(Buffer.from([7, ...appearance()]));
    expect(frame).toHaveLength(1);
  });

  it('rejects empty frame inputs and ill-formed UTF-16 names when encoding', () => {
    expect(code(() => encodeClientFrame([]))).toBe('empty_frame');
    expect(code(() => encodeServerFrame([]))).toBe('empty_frame');
    expect(code(() => encodeClientMessage({ type: 'RENAME', name: '\uD800x' }))).toBe('bad_utf8');
    expect(code(() => encodeClientMessage({ type: 'RENAME', name: 'x\uDC00' }))).toBe('bad_utf8');
    expect(encodeClientMessage({ type: 'RENAME', name: '\u{1F600}' })).toHaveLength(6);
  });

  it('requires appearance reserved bytes 19 to 23 to be zero and exactly 24 bytes', () => {
    for (let i = 19; i < 24; i++) {
      const bad = appearance();
      bad[i] = 1;
      expect(code(() => decodeClientMessage(bytes(7, ...bad)))).toBe('reserved_appearance');
      expect(code(() => encodeClientMessage({ type: 'APPEARANCE', code: bad }))).toBe(
        'reserved_appearance',
      );
      expect(code(() => decodeServerMessage(bytes(9, 1, 1, 2, 97, 98, ...bad)))).toBe(
        'reserved_appearance',
      );
    }
    expect(code(() => encodeClientMessage({ type: 'APPEARANCE', code: new Uint8Array(23) }))).toBe(
      'bad_length',
    );
    expect(code(() => encodeClientMessage({ type: 'APPEARANCE', code: new Uint8Array(25) }))).toBe(
      'bad_length',
    );
    expect(code(() => decodeClientMessage(bytes(7, ...appearance().slice(0, 23))))).toBe(
      'truncated',
    );
  });

  it('accepts only the documented reasons', () => {
    expect(code(() => decodeServerMessage(bytes(13, 7)))).toBe('bad_reason');
    expect(code(() => decodeServerMessage(bytes(13, 6)))).toBe('no error');
    expect(code(() => decodeServerMessage(bytes(11, 3)))).toBe('bad_reason');
    expect(code(() => decodeServerMessage(bytes(8, 1, 3)))).toBe('bad_reason');
    expect(code(() => decodeServerMessage(bytes(5, 1, 1)))).toBe('bad_reason');
    expect(code(() => encodeServerMessage({ type: 'BYE', reason: 7 }))).toBe('bad_reason');
    expect(code(() => encodeServerMessage({ type: 'LEAVE', slot: 1, reason: 1 }))).toBe(
      'bad_reason',
    );
  });
});

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('fuzz', () => {
  it('lets only ProtocolError escape 20,000+ mutated, truncated and random inputs, in bounded time', () => {
    const random = mulberry32(0x57a45);
    const int = (n: number) => Math.floor(random() * n);
    const clientSeeds = clientSamples.map((m) => encodeClientMessage(m));
    const serverSeeds = serverSamples.map((m) => encodeServerMessage(m));
    clientSeeds.push(encodeClientFrame(clientSamples.slice(0, 6)));
    serverSeeds.push(encodeServerFrame(serverSamples.slice(0, 12)));

    const mutate = (seed: Uint8Array): Uint8Array => {
      const out = Array.from(seed);
      switch (int(5)) {
        case 0:
          out[int(out.length)] = int(256);
          break;
        case 1:
          out.length = int(out.length + 1);
          break;
        case 2:
          out[int(out.length)] ^= 1 << int(8);
          break;
        case 3:
          out.splice(int(out.length + 1), 0, int(256));
          break;
        default:
          for (let i = int(4) + 1; i > 0; i--) out[int(out.length)] = int(256);
      }
      return Uint8Array.from(out);
    };
    const randomBytes = () => Uint8Array.from({ length: int(300) }, () => int(256));

    const start = performance.now();
    let decoded = 0;
    let rejected = 0;
    const attempt = (fn: () => unknown) => {
      try {
        fn();
        decoded++;
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        rejected++;
      }
    };
    for (let i = 0; i < 24_000; i++) {
      const pick = int(3);
      const fromClient = random() < 0.5;
      const seeds = fromClient ? clientSeeds : serverSeeds;
      const input = pick === 0 ? randomBytes() : mutate(seeds[int(seeds.length)]);
      attempt(() => (fromClient ? decodeClientFrame(input) : decodeServerFrame(input)));
      attempt(() => (fromClient ? decodeClientMessage(input) : decodeServerMessage(input)));
    }
    expect(decoded).toBeGreaterThan(1000);
    expect(rejected).toBeGreaterThan(10_000);
    expect(performance.now() - start).toBeLessThan(10_000);
  });

  it('survives hostile maximal counts without allocating past the frame', () => {
    const start = performance.now();
    const updateLie = new Uint8Array(1000);
    updateLie[0] = SERVER_OPCODES.UPDATE;
    updateLie[1] = 255;
    expect(code(() => decodeServerFrame(updateLie))).toBe('truncated');
    expect(code(() => decodeServerFrame(new Uint8Array(65_535).fill(0x80)))).toBe('unknown_opcode');
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
