import { Bot, type BotOptions } from '../../tools/bots';
import { TestClock } from '../../apps/server/src/clock';
import { hashToken, IDENTITY_COOKIE, issueToken } from '../../apps/server/src/identity';
import { INACTIVE_TTL_MS } from '../../apps/server/src/expiry';
import { lookBytes, playerBytes } from '../../apps/server/src/room/kit';
import { openStore } from '../../apps/server/src/store';
import { makeTempDir, type TempDir } from '../../apps/server/src/testing';
import { ORIGIN } from './harness';
import { startWs, type WsFixture } from './ws-harness';
import type { Socket } from 'node:net';

// The bot driver: real `ws` bots against the composed server on an ephemeral port and a temporary
// SQLite file, on the injected clock. One `step()` is one server tick and is fully fenced, so a
// run does not depend on how fast the machine is:
//   1. the clock advances by the tick period and every bot runs its timers (frames go out);
//   2. wait until the server has read every frame the bots wrote;
//   3. the server ticks;
//   4. wait until every bot has read every byte the server wrote to its socket (a stalled bot,
//      whose reads are paused on purpose, is excluded).

export interface SeedOptions {
  bots: number;
  // Sleepers spread over the cell the bots stand in.
  sleepers?: number;
}

export interface Seeded {
  tmp: TempDir;
  dbPath: string;
  bots: { id: number; cookie: string }[];
}

// Bots stand in AOI cell (2, 4) of test world A, far from its wall (x 202) and water (z 480-520).
export const BOT_ZONE = { x0: 140, x1: 170, zMin: 270, zMax: 300 } as const;

export function seed(options: SeedOptions): Seeded {
  const tmp = makeTempDir('bots-');
  const dbPath = tmp.file('stansworld.sqlite');
  const store = openStore(dbPath, {
    clock: new TestClock(),
    ttlMs: INACTIVE_TTL_MS,
    log: () => undefined,
  });
  try {
    const bots: Seeded['bots'] = [];
    for (let i = 0; i < options.bots; i++) {
      const token = issueToken();
      store.createPlayer(hashToken(token)!);
      const row = store.createCharacter({
        playerId: hashToken(token)!,
        name: `Bot ${String(i).padStart(3, '0')}`,
        appearance: lookBytes(i),
        spawn: () => ({
          x: BOT_ZONE.x0 + (i % 30),
          z: BOT_ZONE.zMin + 2 + (i % 13) * 2,
          heading: 0,
        }),
      });
      bots.push({ id: row.id, cookie: `${IDENTITY_COOKIE}=${token}` });
    }
    for (let i = 0; i < (options.sleepers ?? 0); i++) {
      store.createPlayer(playerBytes(100 + (i % 100)));
    }
    const seen = new Set<number>();
    for (let i = 0; i < (options.sleepers ?? 0); i++) {
      const owner = playerBytes(100 + (i % 100));
      if (!seen.has(i % 100)) seen.add(i % 100);
      store.createCharacter({
        playerId: owner,
        name: `Sleeper ${String(i).padStart(3, '0')}`,
        appearance: lookBytes(i + 3),
        spawn: () => ({ x: 145 + (i % 20) * 1.5, z: 262 + Math.floor(i / 20) * 3, heading: 0 }),
      });
    }
    return { tmp, dbPath, bots };
  } finally {
    store.close();
  }
}

export interface SimOptions extends SeedOptions {
  maxAwake?: number;
  // Per-bot options (decode, sender, profiles, walk).
  bot?: (index: number) => Partial<BotOptions>;
  // Every bot walks along z inside the zone once welcomed.
  walk?: boolean;
}

const FENCE_LIMIT_MS = 15_000;

export class Sim {
  readonly bots: Bot[] = [];
  readonly serverSockets: Socket[] = [];
  readonly handshake: number[] = [];
  readonly stalled = new Set<Bot>();
  steps = 0;

  private constructor(
    readonly fx: WsFixture,
    readonly seeded: Seeded,
  ) {}

  static async start(options: SimOptions): Promise<Sim> {
    return Sim.startOn(seed(options), options);
  }

  // Bots on a database the test prepared itself (wide ids, long names, awake crowds).
  static async startOn(seeded: Seeded, options: Omit<SimOptions, 'sleepers'>): Promise<Sim> {
    const fx = await startWs({
      dbPath: seeded.dbPath,
      maxAwake: options.maxAwake ?? Math.max(32, options.bots),
    });
    const sim = new Sim(fx, seeded);
    fx.app.server.on('upgrade', (_req, socket) => sim.serverSockets.push(socket as Socket));
    for (let i = 0; i < options.bots; i++) {
      const bot = new Bot({
        url: fx.url('/ws'),
        headers: { origin: ORIGIN, cookie: seeded.bots[i].cookie },
        characterId: seeded.bots[i].id,
        walk: options.walk ? { minZ: BOT_ZONE.zMin, maxZ: BOT_ZONE.zMax } : undefined,
        ...options.bot?.(i),
      });
      sim.bots.push(bot);
    }
    return sim;
  }

  get period(): number {
    return this.fx.sched.periods()[0];
  }

  get now(): number {
    return this.fx.clock.now();
  }

  // Opens every bot's socket, one after the other (so the i-th server socket is the i-th bot's).
  async connectAll(): Promise<void> {
    for (const bot of this.bots) await this.connect(bot);
  }

  async connect(bot: Bot, kind: 'hello' | 'resume' = 'hello'): Promise<void> {
    const before = this.serverSockets.length;
    await bot.open(kind, this.now);
    // The server has written only the 101 so far: HELLO is still in flight.
    const index = this.serverSockets.length - 1;
    if (this.serverSockets.length !== before + 1) throw new Error('no server socket for the bot');
    this.socketOf.set(bot, index);
    this.handshake[index] = this.serverSockets[index].bytesWritten;
  }

  private readonly socketOf = new Map<Bot, number>();

  // The step, in the three parts the tick-time test measures separately.
  async pre(): Promise<void> {
    this.fx.clock.advance(this.period);
    const now = this.now;
    for (const bot of this.bots) bot.tick(now);
    await this.upFence();
  }

  work(): void {
    this.fx.sched.fire(this.period);
  }

  async post(): Promise<void> {
    await this.downFence();
    this.steps += 1;
  }

  async step(): Promise<void> {
    await this.pre();
    this.work();
    await this.post();
  }

  async run(ms: number): Promise<void> {
    const steps = Math.round(ms / this.period);
    for (let i = 0; i < steps; i++) await this.step();
  }

  async runUntil(done: () => boolean, what: string, limitMs = 60_000): Promise<void> {
    const limit = Math.round(limitMs / this.period);
    for (let i = 0; i < limit; i++) {
      if (done()) return;
      await this.step();
    }
    if (!done()) throw new Error(`timed out (simulated) waiting for ${what}`);
  }

  private live(bot: Bot): boolean {
    return bot.connected && !bot.connBye && !this.stalled.has(bot);
  }

  private async fence(ready: () => boolean, what: string): Promise<void> {
    const limit = Date.now() + FENCE_LIMIT_MS;
    while (!ready()) {
      if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  private async upFence(): Promise<void> {
    const sent = () => this.bots.reduce((n, b) => n + (b.connected ? b.connFramesSent : 0), 0);
    const total = sent();
    await this.fence(
      () =>
        this.fx.app.net.inspect().reduce((n, s) => n + s.framesReceived, 0) >=
        Math.min(total, sent()),
      'the server to read every frame',
    );
  }

  private async downFence(): Promise<void> {
    await this.fence(
      () =>
        this.bots.every((bot) => {
          if (!this.live(bot)) return true;
          const index = this.socketOf.get(bot)!;
          return (
            this.serverSockets[index].bytesWritten - this.handshake[index] === bot.connWireDown
          );
        }),
      'every bot to read what the server wrote',
    );
  }

  // The tab is visible again: the bot wakes with HELLO (a new socket, captured for the fences), once
  // the server has closed the old one after the SLEEP.
  async show(bot: Bot): Promise<void> {
    await this.fx.wait(() => bot.closed, 'the server to close the slept socket');
    await bot.show((kind) => this.connect(bot, kind));
  }

  stall(bot: Bot): void {
    this.stalled.add(bot);
    bot.stall();
  }

  unstall(bot: Bot): void {
    this.stalled.delete(bot);
    bot.unstall();
  }

  // Steps until every bot has its WELCOME handled, then one more step so the timers start.
  async joinAll(): Promise<void> {
    await this.runUntil(() => this.bots.every((b) => b.welcomed), 'every WELCOME');
  }

  async stop(): Promise<void> {
    for (const bot of this.bots) bot.drop();
    await this.fx.stop();
    this.seeded.tmp.remove();
  }
}
