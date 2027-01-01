import type { Server } from 'node:http';
import type { Clock } from '../clock';
import type { Scheduler } from '../expiry';
import type { Room } from '../room';
import type { Store } from '../store';

export interface NetOptions {
  server: Server;
  room: Room;
  store: Store;
  clock: Clock;
  allowedOrigins: readonly string[];
  scheduler?: Scheduler;
  log?: (message: string) => void;
}

export interface SocketInfo {
  // The character the session joined with (0 before HELLO).
  owner: number;
  bufferedAmount: number;
  retainedBytes: number;
  dirtySlots: number[];
  // Binary frames the socket has delivered to the room, and room frames waiting for the next tick.
  framesReceived: number;
  pendingFrames: number;
}

export interface Net {
  // One tick now: silence rule, room.advance, then one frame per socket.
  tick(): void;
  inspect(): SocketInfo[];
  // Stops admissions and the timer; open sockets stay until `closeAll`.
  stop(): void;
  closeAll(): Promise<void>;
}

export function attachNet(options: NetOptions): Net {
  void options;
  return {
    tick: () => undefined,
    inspect: () => [],
    stop: () => undefined,
    closeAll: () => Promise.resolve(),
  };
}
