import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { CLIENT_FRAME_MAX_BYTES } from '@stansworld/protocol';
import type { Clock } from '../clock';
import { systemScheduler, type Scheduler } from '../expiry';
import { hashToken, isOriginAllowed, normaliseOrigins, readIdentityToken } from '../identity';
import type { Room } from '../room';
import type { Session, Sink } from '../room/session';
import type { Store } from '../store';
import { NET_TICK_MS, SILENCE_MS } from './limits';
import { Outbound } from './outbound';

const WS_PATH = '/ws';
const CLOSE_GRACE_MS = 2_000;

interface Entry {
  ws: WebSocket;
  outbound: Outbound;
  lastRx: number;
  session: Session | undefined;
  framesReceived: number;
  closing: boolean;
  dropped: boolean;
}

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
  const { server, room, store, clock } = options;
  // Logging is best-effort: a throwing logger never changes what the net layer does.
  const log = (message: string): void => {
    try {
      options.log?.(message);
    } catch {
      // nothing more can be done
    }
  };
  const origins = normaliseOrigins(options.allowedOrigins);
  const wss = new WebSocketServer({ noServer: true, maxPayload: CLIENT_FRAME_MAX_BYTES });
  // Requests whose 101 is about to be (or has been) written; ws emits 'headers' just before it.
  const committed = new WeakSet<IncomingMessage>();
  wss.on('headers', (_headers, req) => committed.add(req));
  const sockets = new Set<Entry>();
  let stopped = false;

  const guard = (what: string, action: () => void): void => {
    try {
      action();
    } catch (error) {
      log(`net: ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const drop = (entry: Entry): void => {
    if (entry.dropped) return;
    entry.dropped = true;
    guard('disconnect', () => entry.session?.disconnected());
  };

  const cut = (entry: Entry): void => {
    entry.closing = true;
    entry.ws.terminate();
    drop(entry);
  };

  // A client that does not answer the close handshake is cut after a short while.
  const armFallback = (entry: Entry): void => {
    const fallback = setTimeout(() => entry.ws.terminate(), CLOSE_GRACE_MS);
    fallback.unref();
    entry.ws.once('close', () => clearTimeout(fallback));
  };

  const flush = (entry: Entry): void => {
    if (entry.closing || entry.ws.readyState !== WebSocket.OPEN) return;
    const { frames, pressure } = entry.outbound.flush(entry.ws.bufferedAmount);
    if (pressure === 'terminate') {
      log('net: a socket fell more than 256 KiB behind and was terminated');
      cut(entry);
      return;
    }
    for (const frame of frames) entry.ws.send(frame, { binary: true });
  };

  const accept = (ws: WebSocket, playerId: Uint8Array): void => {
    const entry: Entry = {
      ws,
      outbound: new Outbound(),
      lastRx: clock.monotonic(),
      session: undefined,
      framesReceived: 0,
      closing: false,
      dropped: false,
    };
    sockets.add(entry);
    const sink: Sink = {
      send: (frame) => entry.outbound.push(frame),
      close: () => {
        if (entry.closing) return;
        entry.closing = true;
        if (ws.readyState !== WebSocket.OPEN) return;
        try {
          for (const frame of entry.outbound.drainForClose()) ws.send(frame, { binary: true });
          ws.close(1000);
        } catch (error) {
          log(`net: a farewell failed: ${error instanceof Error ? error.message : String(error)}`);
          ws.terminate();
        }
      },
    };
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (entry.closing) return;
      if (!isBinary) {
        entry.closing = true;
        ws.close(1003);
        drop(entry);
        return;
      }
      entry.lastRx = clock.monotonic();
      entry.framesReceived++;
      try {
        entry.session?.receive(new Uint8Array(data as Buffer));
      } catch (error) {
        log(`net: a frame was refused: ${error instanceof Error ? error.message : String(error)}`);
        entry.closing = true;
        ws.close(1002);
        drop(entry);
      }
    });
    ws.on('close', () => {
      entry.closing = true;
      sockets.delete(entry);
      drop(entry);
    });
    ws.on('error', (error) => {
      log(`net: socket error: ${error.message}`);
      if (ws.readyState === WebSocket.CLOSING) {
        // ws has queued its own close frame (1009 for an oversize frame): let it be written.
        entry.closing = true;
        drop(entry);
        armFallback(entry);
        return;
      }
      cut(entry);
    });
    try {
      entry.session = room.connect(playerId, sink);
    } catch (error) {
      log(`net: room.connect failed: ${error instanceof Error ? error.message : String(error)}`);
      entry.closing = true;
      sockets.delete(entry);
      ws.close(1011);
      armFallback(entry);
    }
  };

  const refuse = (socket: Duplex, status: number, text: string): void => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node drops the http server's socket error listener on upgrade, and ws adds its own only
    // after a 101: without this a reset on any refused upgrade is an unhandled 'error' event.
    socket.on('error', () => socket.destroy());
    try {
      if (stopped) return refuse(socket, 503, 'Service Unavailable');
      let path: string;
      try {
        path = new URL(req.url ?? '/', 'http://localhost').pathname;
      } catch {
        return refuse(socket, 400, 'Bad Request');
      }
      if (path !== WS_PATH) return refuse(socket, 404, 'Not Found');
      if (!isOriginAllowed(req.headers.origin, origins)) return refuse(socket, 403, 'Forbidden');
      const token = readIdentityToken(req.headers.cookie);
      const playerId = token === undefined ? undefined : hashToken(token);
      let known: boolean;
      try {
        known = playerId !== undefined && store.getPlayer(playerId) !== undefined;
      } catch (error) {
        log(`net: player lookup failed: ${error instanceof Error ? error.message : String(error)}`);
        return refuse(socket, 500, 'Internal Server Error');
      }
      if (!playerId || !known) return refuse(socket, 401, 'Unauthorized');
      wss.handleUpgrade(req, socket, head, (ws) => accept(ws, playerId));
    } catch (error) {
      log(`net: upgrade failed: ${error instanceof Error ? error.message : String(error)}`);
      // Never write HTTP once the 101 may be on the wire.
      if (committed.has(req)) socket.destroy();
      else refuse(socket, 500, 'Internal Server Error');
    }
  });

  const tick = (): void => {
    const mono = clock.monotonic();
    for (const entry of [...sockets]) {
      if (!entry.closing && mono - entry.lastRx >= SILENCE_MS) {
        sockets.delete(entry);
        cut(entry);
      }
    }
    guard('tick', () => room.advance(mono));
    for (const entry of [...sockets]) guard('flush', () => flush(entry));
  };

  const timer = (options.scheduler ?? systemScheduler).every(NET_TICK_MS, tick);

  return {
    tick,
    inspect: () =>
      [...sockets].map((entry) => ({
        owner: entry.session?.character?.id ?? 0,
        bufferedAmount: entry.ws.bufferedAmount,
        retainedBytes: entry.outbound.retainedBytes,
        dirtySlots: entry.outbound.dirtySlots,
        framesReceived: entry.framesReceived,
        pendingFrames: entry.outbound.pendingFrames,
      })),
    stop() {
      stopped = true;
      timer.stop();
    },
    async closeAll() {
      const open = [...sockets];
      await Promise.all(
        open.map(
          (entry) =>
            new Promise<void>((resolve) => {
              if (entry.ws.readyState === WebSocket.CLOSED) return resolve();
              entry.ws.once('close', () => resolve());
              armFallback(entry);
              if (entry.ws.readyState === WebSocket.OPEN) {
                entry.closing = true;
                entry.ws.close(1001);
              }
            }),
        ),
      );
      wss.close();
    },
  };
}
