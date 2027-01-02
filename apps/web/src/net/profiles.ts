import { PROFILE_REQ_MAX } from '@stansworld/protocol';
import { PROFILE_IN_FLIGHT_MS, PROFILE_REQ_PER_SECOND, PROFILE_WINDOW_MS } from './constants';

export interface Profile {
  id: number;
  revision: number;
  name: string;
  appearance: Uint8Array;
}

// Profiles by character id; an older revision never replaces a newer one.
export class ProfileCache {
  private readonly byId = new Map<number, Profile>();

  get size(): number {
    return this.byId.size;
  }

  get(id: number): Profile | undefined {
    return this.byId.get(id);
  }

  all(): Profile[] {
    return [...this.byId.values()];
  }

  // True when the cache holds this revision or a newer one.
  has(id: number, revision: number): boolean {
    const held = this.byId.get(id);
    return held !== undefined && held.revision >= revision;
  }

  store(profile: Profile): void {
    const held = this.byId.get(profile.id);
    if (held && held.revision > profile.revision) return;
    this.byId.set(profile.id, profile);
  }
}

export interface Wanted {
  id: number;
  revision: number;
}

export interface Plan {
  // PROFILE_REQ id lists to send now (at most 48 ids each).
  requests: number[][];
  // When to plan again, in ms from now, or undefined when nothing is waiting.
  retryInMs: number | undefined;
}

// Decides which PROFILE_REQs to send: only ids that are wanted (drawn) and not cached at the wanted
// revision, none that is in flight, at most 48 ids per request and at most PROFILE_REQ_PER_SECOND
// requests in any PROFILE_WINDOW_MS window (the server's own limit is 4/s).
export class ProfilePlanner {
  private readonly inFlight = new Map<number, number>();
  private sent: number[] = [];

  constructor(private readonly cache: ProfileCache) {}

  // A new session: nothing is in flight any more. The request history stays (the server's budget
  // belongs to the player, not to the socket).
  reset(): void {
    this.inFlight.clear();
  }

  answered(id: number): void {
    this.inFlight.delete(id);
  }

  plan(wanted: readonly Wanted[], nowMs: number): Plan {
    for (const [id, expires] of this.inFlight) if (expires <= nowMs) this.inFlight.delete(id);
    this.sent = this.sent.filter((t) => t > nowMs - PROFILE_WINDOW_MS);

    const missing: number[] = [];
    const seen = new Set<number>();
    for (const w of wanted) {
      if (seen.has(w.id)) continue;
      seen.add(w.id);
      if (this.cache.has(w.id, w.revision) || this.inFlight.has(w.id)) continue;
      missing.push(w.id);
    }

    const requests: number[][] = [];
    let cursor = 0;
    while (cursor < missing.length && this.sent.length < PROFILE_REQ_PER_SECOND) {
      const ids = missing.slice(cursor, cursor + PROFILE_REQ_MAX);
      cursor += ids.length;
      requests.push(ids);
      this.sent.push(nowMs);
      for (const id of ids) this.inFlight.set(id, nowMs + PROFILE_IN_FLIGHT_MS);
    }

    let retryInMs: number | undefined;
    if (cursor < missing.length) {
      retryInMs = Math.max(1, this.sent[0] + PROFILE_WINDOW_MS - nowMs);
    } else {
      for (const w of wanted) {
        const expires = this.inFlight.get(w.id);
        if (expires === undefined) continue;
        const wait = Math.max(1, expires - nowMs);
        if (retryInMs === undefined || wait < retryInMs) retryInMs = wait;
      }
    }
    return { requests, retryInMs };
  }
}
