import { SERVER_FRAME_MAX_BYTES, TICK_MS } from './constants';

export type Direction = 'client' | 'server';

// The current server tick from the synchronised server clock (WELCOME or PONG server time).
export function serverTick(serverTimeMs: number): number {
  return Math.floor(serverTimeMs / TICK_MS);
}

// The UPDATE tick stamp is the server tick number modulo 256. The reference must be the current
// synchronised server tick (`serverTick(...)`), never the previous stamp, so a late join or an
// idle gap longer than 12.8 s still resolves correctly. Returns the value congruent to the stamp
// modulo 256 nearest the reference; an exact half turn (distance 128) resolves forward.
export function unwrapTick(referenceTick: number, tickByte: number): number {
  if (!Number.isInteger(tickByte) || tickByte < 0 || tickByte > 0xff) {
    throw new RangeError('tickByte must be a u8');
  }
  const ahead = (((tickByte - referenceTick) % 256) + 256) % 256;
  return referenceTick + (ahead <= 128 ? ahead : ahead - 256);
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
