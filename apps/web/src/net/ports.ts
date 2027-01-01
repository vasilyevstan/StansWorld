import type { World } from '@stansworld/world';

// Everything the network core needs from the outside world is injected through these ports, so it
// imports nothing from the DOM, Three.js or tools/. A browser WebSocket satisfies WebSocketLike
// directly; the tests wrap the real `ws` client.
export interface WebSocketLike {
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: Uint8Array): void;
  close(code?: number): void;
}

// Local milliseconds that only move forward (`performance.now()`).
export interface Clock {
  now(): number;
}

export type Cancel = () => void;

export interface Timers {
  // Runs `task` once after `ms`; the returned function cancels it.
  after(ms: number, task: () => void): Cancel;
}

export interface VisibilitySource {
  hidden(): boolean;
  subscribe(listener: (hidden: boolean) => void): Cancel;
}

// Real player input since the last call (and resets it); see ActivityTracker.
export interface ActivitySource {
  consumeInput(): boolean;
}

// The world pack the client has loaded, and the CRC of its three files (`worldHash`).
export interface LoadedWorld {
  world: World;
  hash: number;
}
