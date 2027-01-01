import {
  APPEARANCE_BYTES,
  APPEARANCE_RESERVED_FROM,
  BYE_REASON_MAX,
  CELL_SLEEPER_CAP,
  CLIENT_FRAME_MAX_BYTES,
  FORGET_REASON_MAX,
  MOTION_MAX,
  NAME_WIRE_MAX_BYTES,
  NAME_WIRE_MIN_BYTES,
  PROFILE_REQ_MAX,
  RENAME_MIN_BYTES,
  REJECT_REASON_MAX,
  RESERVED_OPCODE_MIN,
  SERVER_FRAME_MAX_BYTES,
  STATE_MOTION_MASK,
  U48_MAX,
  VARINT_MAX,
  LeaveReason,
} from './constants';

export type ProtocolErrorCode =
  | 'truncated'
  | 'trailing_bytes'
  | 'empty_frame'
  | 'frame_too_large'
  | 'unknown_opcode'
  | 'reserved_opcode'
  | 'varint_too_long'
  | 'varint_noncanonical'
  | 'reserved_state'
  | 'reserved_appearance'
  | 'bad_count'
  | 'bad_length'
  | 'bad_utf8'
  | 'bad_reason'
  | 'bad_value';

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  constructor(code: ProtocolErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

export const CLIENT_OPCODES = {
  HELLO: 1,
  RESUME: 2,
  MOVE: 3,
  HEARTBEAT: 4,
  ACTIVE: 5,
  SLEEP: 6,
  APPEARANCE: 7,
  RENAME: 8,
  PROFILE_REQ: 9,
  PING: 10,
} as const;

export const SERVER_OPCODES = {
  WELCOME: 1,
  CELL: 2,
  CELL_DROP: 3,
  ENTER: 4,
  LEAVE: 5,
  UPDATE: 6,
  SLEEP: 7,
  FORGET: 8,
  PROFILE: 9,
  CORRECT: 10,
  REJECT: 11,
  PONG: 12,
  BYE: 13,
} as const;

export interface Sleeper {
  id: number;
  x: number;
  z: number;
  heading: number;
  revision: number;
}

export interface Mover {
  slot: number;
  x: number;
  z: number;
  heading: number;
  state: number;
}

export type ClientMessage =
  | { type: 'HELLO'; version: number; characterId: number }
  | { type: 'RESUME'; version: number; characterId: number }
  | { type: 'MOVE'; x: number; z: number; heading: number; state: number }
  | { type: 'HEARTBEAT' }
  | { type: 'ACTIVE' }
  | { type: 'SLEEP' }
  | { type: 'APPEARANCE'; code: Uint8Array }
  | { type: 'RENAME'; name: string }
  | { type: 'PROFILE_REQ'; ids: number[] }
  | { type: 'PING'; t: number };

export type ServerMessage =
  | {
      type: 'WELCOME';
      version: number;
      slot: number;
      epoch: number;
      serverTime: number;
      seed: number;
      worldHash: number;
      spawnX: number;
      spawnZ: number;
      spawnHeading: number;
      tickRate: number;
    }
  | { type: 'CELL'; cell: number; overflow: number; sleepers: Sleeper[] }
  | { type: 'CELL_DROP'; cell: number }
  | {
      type: 'ENTER';
      slot: number;
      id: number;
      x: number;
      z: number;
      heading: number;
      state: number;
      revision: number;
    }
  | { type: 'LEAVE'; slot: number; reason: number }
  | { type: 'UPDATE'; tick: number; movers: Mover[] }
  | { type: 'SLEEP'; slot: number; x: number; z: number; heading: number }
  | { type: 'FORGET'; id: number; reason: number }
  | { type: 'PROFILE'; id: number; revision: number; name: string; appearance: Uint8Array }
  | { type: 'CORRECT'; x: number; z: number; heading: number }
  | { type: 'REJECT'; reason: number }
  | { type: 'PONG'; t: number; serverTime: number }
  | { type: 'BYE'; reason: number };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class Writer {
  private buffer = new Uint8Array(1024);
  length = 0;

  byte(value: number): void {
    if (this.length === this.buffer.length) this.grow(1);
    this.buffer[this.length++] = value;
  }

  private grow(extra: number): void {
    const next = new Uint8Array(Math.max(this.buffer.length * 2, this.length + extra));
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
  }

  // A copy that owns exactly the bytes written.
  finish(): Uint8Array {
    return this.buffer.slice(0, this.length);
  }

  uint(value: number, max: number, what: string): void {
    if (!Number.isInteger(value) || value < 0 || value > max) {
      throw new ProtocolError('bad_value', `${what} ${value} is outside 0..${max}`);
    }
  }

  u8(value: number, what = 'u8'): void {
    // An integer 0..255 is its own low byte; anything else takes the slow path and throws.
    if (typeof value !== 'number' || value !== (value & 0xff)) this.uint(value, 0xff, what);
    this.byte(value);
  }

  u16(value: number, what = 'u16'): void {
    this.uint(value, 0xffff, what);
    this.byte(value & 0xff);
    this.byte(value >>> 8);
  }

  u32(value: number, what = 'u32'): void {
    this.uint(value, 0xffffffff, what);
    this.byte(value & 0xff);
    this.byte((value >>> 8) & 0xff);
    this.byte((value >>> 16) & 0xff);
    this.byte(value >>> 24);
  }

  u48(value: number, what = 'u48'): void {
    this.uint(value, U48_MAX, what);
    const high = Math.floor(value / 2 ** 32);
    this.u32(value - high * 2 ** 32);
    this.u16(high);
  }

  varint(value: number, what = 'varint'): void {
    this.uint(value, VARINT_MAX, what);
    let rest = value;
    while (rest > 0x7f) {
      this.byte((rest & 0x7f) | 0x80);
      rest = Math.floor(rest / 128);
    }
    this.byte(rest);
  }

  state(value: number): void {
    checkState(value);
    this.byte(value);
  }

  raw(data: Uint8Array): void {
    if (this.length + data.length > this.buffer.length) this.grow(data.length);
    this.buffer.set(data, this.length);
    this.length += data.length;
  }

  appearance(code: Uint8Array): void {
    if (code.length !== APPEARANCE_BYTES) {
      throw new ProtocolError('bad_length', `appearance is ${code.length} bytes, not 24`);
    }
    if (code.subarray(APPEARANCE_RESERVED_FROM).some((byte) => byte !== 0)) {
      throw new ProtocolError('reserved_appearance', 'appearance bytes 19-23 must be zero');
    }
    this.raw(code);
  }

  name(name: string, minBytes: number): void {
    if (/[\ud800-\udfff]/u.test(name)) {
      throw new ProtocolError('bad_utf8', 'name has an unpaired surrogate');
    }
    const data = utf8Encoder.encode(name);
    if (data.length < minBytes || data.length > NAME_WIRE_MAX_BYTES) {
      throw new ProtocolError('bad_length', `name is ${data.length} bytes`);
    }
    this.byte(data.length);
    this.raw(data);
  }
}

function checkState(state: number): void {
  if (!Number.isInteger(state) || state < 0 || state > 0xff) {
    throw new ProtocolError('bad_value', `state ${state} is not a byte`);
  }
  if ((state & ~STATE_MOTION_MASK) !== 0) {
    throw new ProtocolError(
      'reserved_state',
      `state bits 3-7 must be zero (0x${state.toString(16)})`,
    );
  }
  if (state > MOTION_MAX) throw new ProtocolError('reserved_state', `motion ${state} is undefined`);
}

function checkReason(reason: number, max: number, what: string): void {
  if (!Number.isInteger(reason) || reason < 0 || reason > max) {
    throw new ProtocolError('bad_reason', `${what} reason ${reason}`);
  }
}

class Reader {
  pos = 0;
  constructor(readonly data: Uint8Array) {}

  get remaining(): number {
    return this.data.length - this.pos;
  }

  need(n: number): void {
    if (this.remaining < n) {
      throw new ProtocolError('truncated', `need ${n} more bytes, have ${this.remaining}`);
    }
  }

  u8(): number {
    this.need(1);
    return this.data[this.pos++];
  }

  u16(): number {
    this.need(2);
    const value = this.data[this.pos] | (this.data[this.pos + 1] << 8);
    this.pos += 2;
    return value;
  }

  u32(): number {
    this.need(4);
    const d = this.data;
    const p = this.pos;
    this.pos += 4;
    return (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) >>> 0;
  }

  u48(): number {
    const low = this.u32();
    return this.u16() * 2 ** 32 + low;
  }

  varint(): number {
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const byte = this.u8();
      value += (byte & 0x7f) * 128 ** i;
      if ((byte & 0x80) === 0) {
        if (i > 0 && byte === 0) {
          throw new ProtocolError('varint_noncanonical', 'varint has a redundant zero byte');
        }
        return value;
      }
    }
    throw new ProtocolError('varint_too_long', 'varint longer than 4 bytes');
  }

  state(): number {
    const value = this.u8();
    checkState(value);
    return value;
  }

  reason(max: number, what: string): number {
    const value = this.u8();
    checkReason(value, max, what);
    return value;
  }

  take(n: number): Uint8Array {
    this.need(n);
    // A copy, not a view: a Buffer's slice and subarray alias the input frame.
    const out = Uint8Array.from(this.data.subarray(this.pos, this.pos + n));
    this.pos += n;
    return out;
  }

  appearance(): Uint8Array {
    const code = this.take(APPEARANCE_BYTES);
    if (code.subarray(APPEARANCE_RESERVED_FROM).some((byte) => byte !== 0)) {
      throw new ProtocolError('reserved_appearance', 'appearance bytes 19-23 must be zero');
    }
    return code;
  }

  name(minBytes: number): string {
    const length = this.u8();
    if (length < minBytes || length > NAME_WIRE_MAX_BYTES) {
      throw new ProtocolError('bad_length', `name length ${length}`);
    }
    const data = this.take(length);
    try {
      return utf8Decoder.decode(data);
    } catch {
      throw new ProtocolError('bad_utf8', 'name is not valid UTF-8');
    }
  }
}

function encodeClient(w: Writer, m: ClientMessage): void {
  w.byte(CLIENT_OPCODES[m.type]);
  switch (m.type) {
    case 'HELLO':
    case 'RESUME':
      w.u8(m.version, 'version');
      w.varint(m.characterId, 'characterId');
      break;
    case 'MOVE':
      w.u16(m.x, 'x');
      w.u16(m.z, 'z');
      w.u8(m.heading, 'heading');
      w.state(m.state);
      break;
    case 'HEARTBEAT':
    case 'ACTIVE':
    case 'SLEEP':
      break;
    case 'APPEARANCE':
      w.appearance(m.code);
      break;
    case 'RENAME':
      w.name(m.name, RENAME_MIN_BYTES);
      break;
    case 'PROFILE_REQ':
      if (m.ids.length > PROFILE_REQ_MAX) {
        throw new ProtocolError('bad_count', `${m.ids.length} ids exceeds ${PROFILE_REQ_MAX}`);
      }
      w.u8(m.ids.length);
      for (const id of m.ids) w.varint(id, 'id');
      break;
    case 'PING':
      w.u32(m.t, 't');
      break;
  }
}

function encodeServer(w: Writer, m: ServerMessage): void {
  w.byte(SERVER_OPCODES[m.type]);
  switch (m.type) {
    case 'WELCOME':
      w.u8(m.version, 'version');
      w.u8(m.slot, 'slot');
      w.u48(m.epoch, 'epoch');
      w.u48(m.serverTime, 'serverTime');
      w.u32(m.seed, 'seed');
      w.u32(m.worldHash, 'worldHash');
      w.u16(m.spawnX, 'spawnX');
      w.u16(m.spawnZ, 'spawnZ');
      w.u8(m.spawnHeading, 'spawnHeading');
      w.u8(m.tickRate, 'tickRate');
      break;
    case 'CELL':
      if (m.sleepers.length > CELL_SLEEPER_CAP) {
        throw new ProtocolError('bad_count', `${m.sleepers.length} sleepers exceeds the cap`);
      }
      w.u8(m.cell, 'cell');
      w.u8(m.sleepers.length);
      w.varint(m.overflow, 'overflow');
      for (const s of m.sleepers) {
        w.varint(s.id, 'id');
        w.u16(s.x, 'x');
        w.u16(s.z, 'z');
        w.u8(s.heading, 'heading');
        w.varint(s.revision, 'revision');
      }
      break;
    case 'CELL_DROP':
      w.u8(m.cell, 'cell');
      break;
    case 'ENTER':
      w.u8(m.slot, 'slot');
      w.varint(m.id, 'id');
      w.u16(m.x, 'x');
      w.u16(m.z, 'z');
      w.u8(m.heading, 'heading');
      w.state(m.state);
      w.varint(m.revision, 'revision');
      break;
    case 'LEAVE':
      checkReason(m.reason, LeaveReason.aoi, 'leave');
      w.u8(m.slot, 'slot');
      w.u8(m.reason);
      break;
    case 'UPDATE':
      w.u8(m.movers.length, 'count');
      w.u8(m.tick, 'tick');
      for (const s of m.movers) {
        w.u8(s.slot, 'slot');
        w.u16(s.x, 'x');
        w.u16(s.z, 'z');
        w.u8(s.heading, 'heading');
        w.state(s.state);
      }
      break;
    case 'SLEEP':
      w.u8(m.slot, 'slot');
      w.u16(m.x, 'x');
      w.u16(m.z, 'z');
      w.u8(m.heading, 'heading');
      break;
    case 'FORGET':
      checkReason(m.reason, FORGET_REASON_MAX, 'forget');
      w.varint(m.id, 'id');
      w.u8(m.reason);
      break;
    case 'PROFILE':
      w.varint(m.id, 'id');
      w.varint(m.revision, 'revision');
      w.name(m.name, NAME_WIRE_MIN_BYTES);
      w.appearance(m.appearance);
      break;
    case 'CORRECT':
      w.u16(m.x, 'x');
      w.u16(m.z, 'z');
      w.u8(m.heading, 'heading');
      break;
    case 'REJECT':
      checkReason(m.reason, REJECT_REASON_MAX, 'reject');
      w.u8(m.reason);
      break;
    case 'PONG':
      w.u32(m.t, 't');
      w.u48(m.serverTime, 'serverTime');
      break;
    case 'BYE':
      checkReason(m.reason, BYE_REASON_MAX, 'bye');
      w.u8(m.reason);
      break;
  }
}

function readOpcode(r: Reader): number {
  const op = r.u8();
  if (op >= RESERVED_OPCODE_MIN) throw new ProtocolError('reserved_opcode', `opcode ${op}`);
  return op;
}

function unknownOpcode(op: number): ProtocolError {
  return new ProtocolError('unknown_opcode', `opcode ${op}`);
}

function readClient(r: Reader): ClientMessage {
  const op = readOpcode(r);
  switch (op) {
    case CLIENT_OPCODES.HELLO:
    case CLIENT_OPCODES.RESUME: {
      const version = r.u8();
      const characterId = r.varint();
      return { type: op === CLIENT_OPCODES.HELLO ? 'HELLO' : 'RESUME', version, characterId };
    }
    case CLIENT_OPCODES.MOVE:
      return { type: 'MOVE', x: r.u16(), z: r.u16(), heading: r.u8(), state: r.state() };
    case CLIENT_OPCODES.HEARTBEAT:
      return { type: 'HEARTBEAT' };
    case CLIENT_OPCODES.ACTIVE:
      return { type: 'ACTIVE' };
    case CLIENT_OPCODES.SLEEP:
      return { type: 'SLEEP' };
    case CLIENT_OPCODES.APPEARANCE:
      return { type: 'APPEARANCE', code: r.appearance() };
    case CLIENT_OPCODES.RENAME:
      return { type: 'RENAME', name: r.name(RENAME_MIN_BYTES) };
    case CLIENT_OPCODES.PROFILE_REQ: {
      const count = r.u8();
      if (count > PROFILE_REQ_MAX) {
        throw new ProtocolError('bad_count', `${count} ids exceeds ${PROFILE_REQ_MAX}`);
      }
      const ids: number[] = [];
      for (let i = 0; i < count; i++) ids.push(r.varint());
      return { type: 'PROFILE_REQ', ids };
    }
    case CLIENT_OPCODES.PING:
      return { type: 'PING', t: r.u32() };
    default:
      throw unknownOpcode(op);
  }
}

function readServer(r: Reader): ServerMessage {
  const op = readOpcode(r);
  switch (op) {
    case SERVER_OPCODES.WELCOME:
      return {
        type: 'WELCOME',
        version: r.u8(),
        slot: r.u8(),
        epoch: r.u48(),
        serverTime: r.u48(),
        seed: r.u32(),
        worldHash: r.u32(),
        spawnX: r.u16(),
        spawnZ: r.u16(),
        spawnHeading: r.u8(),
        tickRate: r.u8(),
      };
    case SERVER_OPCODES.CELL: {
      const cell = r.u8();
      const count = r.u8();
      if (count > CELL_SLEEPER_CAP) {
        throw new ProtocolError('bad_count', `${count} sleepers exceeds ${CELL_SLEEPER_CAP}`);
      }
      const overflow = r.varint();
      const sleepers: Sleeper[] = [];
      for (let i = 0; i < count; i++) {
        sleepers.push({
          id: r.varint(),
          x: r.u16(),
          z: r.u16(),
          heading: r.u8(),
          revision: r.varint(),
        });
      }
      return { type: 'CELL', cell, overflow, sleepers };
    }
    case SERVER_OPCODES.CELL_DROP:
      return { type: 'CELL_DROP', cell: r.u8() };
    case SERVER_OPCODES.ENTER:
      return {
        type: 'ENTER',
        slot: r.u8(),
        id: r.varint(),
        x: r.u16(),
        z: r.u16(),
        heading: r.u8(),
        state: r.state(),
        revision: r.varint(),
      };
    case SERVER_OPCODES.LEAVE:
      return { type: 'LEAVE', slot: r.u8(), reason: r.reason(LeaveReason.aoi, 'leave') };
    case SERVER_OPCODES.UPDATE: {
      const count = r.u8();
      const tick = r.u8();
      const movers: Mover[] = [];
      for (let i = 0; i < count; i++) {
        movers.push({ slot: r.u8(), x: r.u16(), z: r.u16(), heading: r.u8(), state: r.state() });
      }
      return { type: 'UPDATE', tick, movers };
    }
    case SERVER_OPCODES.SLEEP:
      return { type: 'SLEEP', slot: r.u8(), x: r.u16(), z: r.u16(), heading: r.u8() };
    case SERVER_OPCODES.FORGET:
      return { type: 'FORGET', id: r.varint(), reason: r.reason(FORGET_REASON_MAX, 'forget') };
    case SERVER_OPCODES.PROFILE:
      return {
        type: 'PROFILE',
        id: r.varint(),
        revision: r.varint(),
        name: r.name(NAME_WIRE_MIN_BYTES),
        appearance: r.appearance(),
      };
    case SERVER_OPCODES.CORRECT:
      return { type: 'CORRECT', x: r.u16(), z: r.u16(), heading: r.u8() };
    case SERVER_OPCODES.REJECT:
      return { type: 'REJECT', reason: r.reason(REJECT_REASON_MAX, 'reject') };
    case SERVER_OPCODES.PONG:
      return { type: 'PONG', t: r.u32(), serverTime: r.u48() };
    case SERVER_OPCODES.BYE:
      return { type: 'BYE', reason: r.reason(BYE_REASON_MAX, 'bye') };
    default:
      throw unknownOpcode(op);
  }
}

function encodeAll<T>(
  messages: readonly T[],
  encode: (w: Writer, m: T) => void,
  maxBytes: number,
): Uint8Array {
  const w = new Writer();
  if (messages.length === 0) throw new ProtocolError('empty_frame', 'frame has no messages');
  for (const m of messages) encode(w, m);
  if (w.length > maxBytes) {
    throw new ProtocolError('frame_too_large', `frame is ${w.length} bytes, max ${maxBytes}`);
  }
  return w.finish();
}

function decodeFrame<T>(data: Uint8Array, read: (r: Reader) => T, maxBytes: number): T[] {
  if (data.length === 0) throw new ProtocolError('empty_frame', 'frame has no messages');
  if (data.length > maxBytes) {
    throw new ProtocolError('frame_too_large', `frame is ${data.length} bytes, max ${maxBytes}`);
  }
  const r = new Reader(data);
  const out: T[] = [];
  while (r.remaining > 0) out.push(read(r));
  return out;
}

function decodeOne<T>(data: Uint8Array, read: (r: Reader) => T): T {
  const r = new Reader(data);
  const message = read(r);
  if (r.remaining > 0) {
    throw new ProtocolError('trailing_bytes', `${r.remaining} bytes after the message`);
  }
  return message;
}

export function encodeClientMessage(message: ClientMessage): Uint8Array {
  return encodeAll([message], encodeClient, Infinity);
}

export function decodeClientMessage(data: Uint8Array): ClientMessage {
  return decodeOne(data, readClient);
}

export function encodeServerMessage(message: ServerMessage): Uint8Array {
  return encodeAll([message], encodeServer, Infinity);
}

export function decodeServerMessage(data: Uint8Array): ServerMessage {
  return decodeOne(data, readServer);
}

export function encodeClientFrame(messages: readonly ClientMessage[]): Uint8Array {
  return encodeAll(messages, encodeClient, CLIENT_FRAME_MAX_BYTES);
}

export function decodeClientFrame(data: Uint8Array): ClientMessage[] {
  return decodeFrame(data, readClient, CLIENT_FRAME_MAX_BYTES);
}

export function encodeServerFrame(messages: readonly ServerMessage[]): Uint8Array {
  return encodeAll(messages, encodeServer, SERVER_FRAME_MAX_BYTES);
}

export function decodeServerFrame(data: Uint8Array): ServerMessage[] {
  return decodeFrame(data, readServer, SERVER_FRAME_MAX_BYTES);
}
