import {
  ProtocolError,
  RATE_LIMITS,
  encodeServerFrame,
  type ServerMessage,
} from '@stansworld/protocol';
import { TokenBucket } from '../rateLimit';
import type { Clock } from '../clock';
import type { AwakeCharacter } from './awake';

// The transport the room writes to. `close` must be idempotent and must not call back into the
// session; the net layer reports a dead socket with `session.disconnected()`.
export interface Sink {
  send(frame: Uint8Array): void;
  close(): void;
}

export type SessionState = 'awaiting' | 'active' | 'closed';

// What a session needs from its room: the decoded frame, the socket's end and the flush.
export interface SessionHost {
  handleFrame(session: Session, frame: unknown): void;
  handleDisconnected(session: Session): void;
}

// One client connection. `receive` and `disconnected` are the whole inbound API; everything the
// server says goes through the outbox and leaves as one frame per room operation.
export class Session {
  state: SessionState = 'awaiting';
  character: AwakeCharacter | undefined;
  readonly moveBucket: TokenBucket;
  readonly profileBucket: TokenBucket;
  private outbox: ServerMessage[] = [];

  constructor(
    private readonly host: SessionHost,
    private readonly sink: Sink,
    readonly playerId: Uint8Array,
    readonly playerKey: string,
    readonly connectedMono: number,
    clock: Clock,
  ) {
    this.moveBucket = new TokenBucket(RATE_LIMITS.move, clock, 'monotonic');
    this.profileBucket = new TokenBucket(RATE_LIMITS.profileReq, clock, 'monotonic');
  }

  // One client WebSocket frame: a whole number of messages, 1 to 256 bytes.
  receive(frame: Uint8Array): void {
    this.host.handleFrame(this, frame);
  }

  // The socket is gone (closed, errored, or silent for 45 s). Idempotent.
  disconnected(): void {
    this.host.handleDisconnected(this);
  }

  get queued(): readonly ServerMessage[] {
    return this.outbox;
  }

  // Queues a message; nothing is queued behind a closed session.
  queue(message: ServerMessage): void {
    if (this.state !== 'closed') this.outbox.push(message);
  }

  // Sends everything queued as one frame. Returns false when the sink failed.
  flush(): boolean {
    if (this.outbox.length === 0) return true;
    const messages = this.outbox;
    this.outbox = [];
    try {
      this.sink.send(encodeServerFrame(messages));
      return true;
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      return false;
    }
  }

  closeSink(): void {
    try {
      this.sink.close();
    } catch {
      // The socket is already gone; there is nothing left to close.
    }
  }
}
