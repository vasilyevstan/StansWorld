import { SERVER_FRAME_MAX_BYTES, TICK_MS } from '@stansworld/protocol';

export const NET_TICK_MS = TICK_MS;
// A socket that has sent no binary frame for this long is terminated.
export const SILENCE_MS = 45_000;
// Above this many bytes in the socket's own buffer, position updates become a dirty-slot set.
export const SOFT_BUFFER_BYTES = 16 * 1024;
// Above this many bytes pending (socket buffer plus retained lifecycle records) the socket is cut.
export const HARD_BUFFER_BYTES = 256 * 1024;
export const WS_FRAME_MAX_BYTES = SERVER_FRAME_MAX_BYTES;

export type Pressure = 'ok' | 'congested' | 'terminate';

export function pressure(bufferedAmount: number, retainedBytes: number): Pressure {
  if (bufferedAmount + retainedBytes > HARD_BUFFER_BYTES) return 'terminate';
  if (bufferedAmount > SOFT_BUFFER_BYTES) return 'congested';
  return 'ok';
}
