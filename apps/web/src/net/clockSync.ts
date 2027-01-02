import { serverTick } from '@stansworld/protocol';
import { CLOCK_SAMPLES } from './constants';

const U32 = 2 ** 32;

export interface ClockSample {
  // Local time the request left, local time the answer arrived, and the server time it carried.
  sentAt: number;
  receivedAt: number;
  serverTime: number;
}

// Round trip of a PING echo. `t` is the local clock truncated to u32 when the PING was sent, so the
// difference is taken modulo 2^32. An echo from the future, or older than 2^31 ms, is not a
// measurement (null).
export function echoRoundTrip(nowMs: number, t: number): number | null {
  if (!Number.isInteger(t) || t < 0 || t >= U32) return null;
  const rtt = (((Math.floor(nowMs) - t) % U32) + U32) % U32;
  return rtt < U32 / 2 ? rtt : null;
}

// The u32 a PING carries for the local time `nowMs`.
export function echoStamp(nowMs: number): number {
  return ((Math.floor(nowMs) % U32) + U32) % U32;
}

// Estimates the server clock from WELCOME and PONG. Every sample gives an offset assuming the
// server stamped the time half way through the round trip; the estimate is the offset of the
// sample with the smallest round trip among the latest CLOCK_SAMPLES, so one slow sample (a
// queued frame, a retransmit) never moves it.
export class ClockSync {
  private samples: { rtt: number; offset: number }[] = [];

  get synced(): boolean {
    return this.samples.length > 0;
  }

  // Round trip of the sample the estimate is built on.
  get rttMs(): number | undefined {
    return this.best()?.rtt;
  }

  reset(): void {
    this.samples = [];
  }

  add(sample: ClockSample): void {
    const rtt = sample.receivedAt - sample.sentAt;
    if (!Number.isFinite(rtt) || rtt < 0 || !Number.isFinite(sample.serverTime)) return;
    this.samples.push({ rtt, offset: sample.serverTime + rtt / 2 - sample.receivedAt });
    if (this.samples.length > CLOCK_SAMPLES) this.samples.shift();
  }

  // The server time at local time `localNowMs`.
  serverNow(localNowMs: number): number {
    const best = this.best();
    if (!best) throw new RangeError('the clock is not synchronised');
    return localNowMs + best.offset;
  }

  serverTickAt(localNowMs: number): number {
    return serverTick(this.serverNow(localNowMs));
  }

  // The smallest round trip; among equals the newest sample.
  private best(): { rtt: number; offset: number } | undefined {
    let best: { rtt: number; offset: number } | undefined;
    for (const s of this.samples) if (!best || s.rtt <= best.rtt) best = s;
    return best;
  }
}
