import { SERVER_FRAME_MAX_BYTES, TICK_MS } from './constants';

export type Direction = 'client' | 'server';

// The UPDATE tick stamp is the server tick number modulo 256. Returns the unwrapped value nearest
// to the previous unwrapped one, so small reordering or repeats resolve backwards and a wrap
// resolves forwards. Seed it with the first stamp seen.
export function unwrapTick(previousUnwrapped: number, tickByte: number): number {
  if (!Number.isInteger(tickByte) || tickByte < 0 || tickByte > 0xff) {
    throw new RangeError('tickByte must be a u8');
  }
  const base = previousUnwrapped - (((previousUnwrapped % 256) + 256) % 256) + tickByte;
  let best = base;
  for (const candidate of [base - 256, base + 256]) {
    if (Math.abs(candidate - previousUnwrapped) < Math.abs(best - previousUnwrapped)) {
      best = candidate;
    }
  }
  return best;
}

export function tickToMs(unwrappedTick: number): number {
  return unwrappedTick * TICK_MS;
}

// Bytes on the wire for one WebSocket frame: payload plus the frame header. Server frames carry
// 2 header bytes, or 4 with the 16-bit extended length from 126 bytes. Client frames add the
// 4-byte mask (6 bytes), and the same 2 extended-length bytes from 126 bytes (8).
export function wireBytes(direction: Direction, payloadLength: number): number {
  if (
    !Number.isInteger(payloadLength) ||
    payloadLength < 0 ||
    payloadLength > SERVER_FRAME_MAX_BYTES
  ) {
    throw new RangeError(`payload length must be 0..${SERVER_FRAME_MAX_BYTES}`);
  }
  const header = (direction === 'client' ? 6 : 2) + (payloadLength >= 126 ? 2 : 0);
  return payloadLength + header;
}
