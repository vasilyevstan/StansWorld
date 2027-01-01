import type { Store } from '../store';
import type { AwakeCharacter } from './awake';
import type { Session } from './session';

export const IDLE_AFTER_MS = 500;

export interface PresenceOptions {
  store: Store;
  mono(): number;
  wall(): number;
  log?: (message: string) => void;
}

// Placeholder so the tests compile before the implementation: it announces nothing.
export class Presence {
  constructor(private readonly options: PresenceOptions) {}
  attach(_character: AwakeCharacter, _session: Session, _kind: 'wake' | 'takeover'): void {}
  moved(_character: AwakeCharacter): void {}
  slept(_character: AwakeCharacter): void {}
  profile(_character: AwakeCharacter, _revision: number): void {}
  tick(): void {}
}
