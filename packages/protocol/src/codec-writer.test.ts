import { describe, expect, it } from 'vitest';
import {
  encodeClientFrame,
  encodeServerFrame,
  encodeServerMessage,
  ProtocolError,
  type ServerMessage,
} from './index';

// Taken by running the same table against the writer at 6db795a (before the byte-buffer rewrite).
const U8_ERRORS: [string, () => unknown, string, string | undefined, string][] = [
  [
    'Infinity',
    () => Infinity,
    'ProtocolError',
    'bad_value',
    'bad_value: version Infinity is outside 0..255',
  ],
  [
    '-Infinity',
    () => -Infinity,
    'ProtocolError',
    'bad_value',
    'bad_value: version -Infinity is outside 0..255',
  ],
  [
    '2 ** 32',
    () => 2 ** 32,
    'ProtocolError',
    'bad_value',
    'bad_value: version 4294967296 is outside 0..255',
  ],
  ['-1', () => -1, 'ProtocolError', 'bad_value', 'bad_value: version -1 is outside 0..255'],
  ['1.5', () => 1.5, 'ProtocolError', 'bad_value', 'bad_value: version 1.5 is outside 0..255'],
  ['NaN', () => NaN, 'ProtocolError', 'bad_value', 'bad_value: version NaN is outside 0..255'],
  ["'5'", () => '5', 'ProtocolError', 'bad_value', 'bad_value: version 5 is outside 0..255'],
  ['true', () => true, 'ProtocolError', 'bad_value', 'bad_value: version true is outside 0..255'],
  ['null', () => null, 'ProtocolError', 'bad_value', 'bad_value: version null is outside 0..255'],
  [
    'undefined',
    () => undefined,
    'ProtocolError',
    'bad_value',
    'bad_value: version undefined is outside 0..255',
  ],
  ['1n', () => 1n, 'ProtocolError', 'bad_value', 'bad_value: version 1 is outside 0..255'],
  [
    'Symbol()',
    () => Symbol('s'),
    'TypeError',
    undefined,
    'Cannot convert a Symbol value to a string',
  ],
];

const hello = (version: unknown) =>
  encodeClientFrame([{ type: 'HELLO', version: version as number, characterId: 1 }]);

describe('u8 validation is exactly the validation before the byte-buffer writer', () => {
  it.each(U8_ERRORS)('%s', (_name, make, cls, code, text) => {
    let caught: unknown;
    try {
      hello(make());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error & { code?: string };
    expect(error.constructor.name).toBe(cls);
    if (cls === 'ProtocolError') expect(error).toBeInstanceOf(ProtocolError);
    expect(error.code).toBe(code);
    expect(error.message).toBe(text);
  });

  it('an object with valueOf is reported as text and its valueOf is never called', () => {
    let calls = 0;
    const input = { valueOf: () => (calls += 1) };
    expect(() => hello(input)).toThrow('bad_value: version [object Object] is outside 0..255');
    expect(calls).toBe(0);
  });

  it('accepts exactly 0..255', () => {
    expect(Array.from(hello(0))).toEqual(Array.from(hello(0)));
    expect(hello(255)[1]).toBe(255);
    expect(() => hello(256)).toThrow('version 256');
  });
});

describe('what the encoders return', () => {
  const profile = (appearance: Uint8Array): ServerMessage => ({
    type: 'PROFILE',
    id: 7,
    revision: 3,
    name: 'Ada',
    appearance,
  });
  const look = () => Uint8Array.from({ length: 24 }, (_, k) => (k < 19 ? k & 0x0f : 0));

  it('owns exactly the bytes written: offset 0 and a buffer of the same length', () => {
    const outs = [
      encodeServerFrame([profile(look())]),
      encodeServerMessage(profile(look())),
      encodeClientFrame([{ type: 'HELLO', version: 1, characterId: 1 }]),
    ];
    for (const out of outs) {
      expect(out.byteOffset).toBe(0);
      expect(out.buffer.byteLength).toBe(out.length);
    }
  });

  it('a look that is a view at a non-zero offset encodes the same bytes as a plain copy', () => {
    const plain = encodeServerFrame([profile(look())]);
    const bigger = new Uint8Array(100);
    bigger.set(look(), 40);
    const view = bigger.subarray(40, 64);
    expect(view.byteOffset).toBe(40);
    const pooled = Buffer.from(look());
    expect(Array.from(encodeServerFrame([profile(view)]))).toEqual(Array.from(plain));
    expect(Array.from(encodeServerFrame([profile(pooled)]))).toEqual(Array.from(plain));
  });
});
