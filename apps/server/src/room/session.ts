import { RATE_LIMITS, encodeServerFrame, type ServerMessage } from '@stansworld/protocol';
import { TokenBucket } from '../rateLimit';
import type { AwakeCharacter } from './awake';

// The transport the room writes to. `close` must be idempotent and must not call back into the
// session; the net layer reports a dead socket with `session.disconnected()`. Whatever `send` or
// `close` throws is caught by the room and counts as the socket being gone. A sink may call back
// into the room: such calls run after the delivery in progress has finished.
export interface Sink {
  send(frame: Uint8Array): void;
  close(): void;
}

export type SessionState = 'awaiting' | 'active' | 'closed';

// How a closed session leaves: 'deliver' sends its outbox (BYE last) and closes the sink; 'quiet'
// discards the outbox and closes the sink; 'dead' means the socket is already gone and is left alone.
export type SessionExit = 'deliver' | 'quiet' | 'dead';

// What a session needs from its room: the inbound frame and the socket's end.
export interface SessionHost {
  handleFrame(session: Session, frame: unknown): void;
  handleDisconnected(session: Session): void;
}

// One client connection. `receive` and `disconnected` are the whole inbound API. Everything the
// server says goes through the outbox; the room changes its state first and calls the sink last,
// from `deliver`. A closed session is terminal: it queues and sends nothing more.
export class Session {
  state: SessionState = 'awaiting';
  character: AwakeCharacter | undefined;
  exit: SessionExit | undefined;
  // Set by the room when the connect operation runs (in queue order).
  connectedMono = 0;
  moveBucket: TokenBucket = new TokenBucket(RATE_LIMITS.move, 0);
  profileBucket: TokenBucket = new TokenBucket(RATE_LIMITS.profileReq, 0);
  private outbox: ServerMessage[] = [];
  private finished = false;

  constructor(
    private readonly host: SessionHost,
    private readonly sink: Sink,
    readonly playerId: Uint8Array,
    readonly playerKey: string,
  ) {}

  // The connect operation ran at `mono`: the HELLO deadline and both buckets start there.
  register(mono: number): void {
    this.connectedMono = mono;
    this.moveBucket = new TokenBucket(RATE_LIMITS.move, mono);
    this.profileBucket = new TokenBucket(RATE_LIMITS.profileReq, mono);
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

  // Something is waiting to leave, or the sink still has to be closed.
  get pending(): boolean {
    return (
      !this.finished && (this.outbox.length > 0 || this.exit === 'deliver' || this.exit === 'quiet')
    );
  }

  // Makes the session terminal. State only: the sink is not touched until `deliver`. The links to
  // its character are dropped here; the room drops the session from its registry once `deliver`
  // has sent the last output.
  terminate(exit: SessionExit, farewell?: ServerMessage): void {
    if (this.state === 'closed') return;
    if (farewell) this.outbox.push(farewell);
    this.state = 'closed';
    this.exit = exit;
    this.character = undefined;
    if (exit !== 'deliver') this.outbox = [];
    if (exit === 'dead') this.finished = true;
  }

  // The only place the sink is called: sends the outbox as one frame, then closes the sink of a
  // terminal session. Returns false when the sink threw while the session was still open. Encoding
  // happens before the sink call, so an encoder bug is a programming error and propagates.
  deliver(): boolean {
    if (this.finished) return true;
    let ok = true;
    if (this.outbox.length > 0) {
      const messages = this.outbox;
      this.outbox = [];
      const bytes = encodeServerFrame(messages);
      try {
        this.sink.send(bytes);
      } catch {
        ok = false;
      }
    }
    if (this.exit === 'deliver' || this.exit === 'quiet') {
      this.finished = true;
      try {
        this.sink.close();
      } catch {
        // The socket is already gone; there is nothing left to close.
      }
    }
    return ok;
  }
}
