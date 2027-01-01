import { fork, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { Bot } from '../../tools/bots';
import { ORIGIN } from './harness';
import { BOT_ZONE, seed, type Seeded } from './bot-sim';

// The bots in this process, the server in a child process (bot-remote-child.ts). One `step()` is
// one fully fenced server tick, as in Sim, but the fences read the server's counters over IPC.

const FENCE_LIMIT_MS = 30_000;

export interface TickTiming {
  whole: number;
  advance: number;
  gc: number;
  // Real room.advance executions of this step: exactly one, or the timing measured nothing.
  ticks: number;
}

// Calculated downstream of a bot that sees 99 movers (plan §6): 700 B per tick.
export const CALCULATED_DOWN_PER_TICK = 700;

// A timed window only counts if the bots really received the load: each bot must have read at least
// `share` of the calculated downstream, else the gate measured an empty server.
export function downstreamShortfalls(
  before: readonly number[],
  after: readonly number[],
  ticks: number,
  share = 0.85,
): string[] {
  const need = share * CALCULATED_DOWN_PER_TICK * ticks;
  const problems: string[] = [];
  for (let i = 0; i < before.length; i++) {
    const got = (after[i] ?? 0) - before[i];
    if (got < need) problems.push(`bot ${i} read ${got} B in ${ticks} ticks, needs ${need} B`);
  }
  return problems;
}

export class RemoteSim {
  readonly bots: Bot[] = [];
  private child!: ChildProcess;
  private nextId = 1;
  private readonly waiting = new Map<number, (body: Record<string, unknown>) => void>();
  private readonly handshake: number[] = [];
  private period = 0;
  private now = 0;
  private seeded!: Seeded;
  private exited = false;

  static async start(
    count: number,
    options: { slowTickMs?: number; skipTick?: boolean } = {},
  ): Promise<RemoteSim> {
    const sim = new RemoteSim();
    sim.seeded = seed({ bots: count });
    const entry = resolve(__dirname, 'bot-remote-child.ts');
    sim.child = fork(entry, [], { execArgv: ['--import', 'tsx'], stdio: 'inherit' });
    sim.child.on('message', (body: Record<string, unknown>) => {
      const done = sim.waiting.get(body.id as number);
      if (done) {
        sim.waiting.delete(body.id as number);
        done(body);
      }
    });
    sim.child.on('exit', () => {
      sim.exited = true;
    });
    await new Promise<void>((ready, fail) => {
      sim.waiting.set(0, () => ready());
      sim.child.once('error', fail);
    });
    const started = await sim.call({
      cmd: 'start',
      dbPath: sim.seeded.dbPath,
      maxAwake: Math.max(32, count),
      slowTickMs: options.slowTickMs ?? 0,
      skipTick: options.skipTick ?? false,
    });
    sim.period = started.period as number;
    sim.now = started.now as number;
    for (let i = 0; i < count; i++) {
      sim.bots.push(
        new Bot({
          url: started.url as string,
          headers: { origin: ORIGIN, cookie: sim.seeded.bots[i].cookie },
          characterId: sim.seeded.bots[i].id,
          walk: { minZ: BOT_ZONE.zMin, maxZ: BOT_ZONE.zMax },
        }),
      );
    }
    return sim;
  }

  private call(
    message: { cmd: string } & Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((done, fail) => {
      this.waiting.set(id, (body) =>
        body.error ? fail(new Error(String(body.error))) : done(body),
      );
      this.child.send({ id, ...message });
    });
  }

  async connectAll(): Promise<void> {
    for (let i = 0; i < this.bots.length; i++) {
      await this.bots[i].open('hello', this.now);
      const stats = await this.call({ cmd: 'stats' });
      const written = stats.bytesWritten as number[];
      if (written.length !== i + 1) throw new Error('no server socket for the bot');
      this.handshake[i] = written[i];
    }
  }

  private async fence(ready: () => Promise<boolean>, what: string): Promise<void> {
    const limit = Date.now() + FENCE_LIMIT_MS;
    while (!(await ready())) {
      if (this.exited) throw new Error('the server process exited');
      if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`);
      await new Promise<void>((done) => setImmediate(done));
    }
  }

  async pre(): Promise<void> {
    this.now = (await this.call({ cmd: 'advance', ms: this.period })).now as number;
    for (const bot of this.bots) bot.tick(this.now);
    const sent = this.bots.reduce((n, b) => n + (b.connected ? b.connFramesSent : 0), 0);
    await this.fence(
      async () => ((await this.call({ cmd: 'stats' })).framesReceived as number) >= sent,
      'the server to read every frame',
    );
  }

  async work(): Promise<TickTiming> {
    const timing = (await this.call({ cmd: 'work' })) as unknown as TickTiming;
    if (timing.ticks !== 1) {
      throw new Error(`the server ran ${timing.ticks} ticks in one step, not 1`);
    }
    return timing;
  }

  async post(): Promise<void> {
    await this.fence(async () => {
      const written = (await this.call({ cmd: 'stats' })).bytesWritten as number[];
      return this.bots.every(
        (bot, i) => !bot.connected || written[i] - this.handshake[i] === bot.connWireDown,
      );
    }, 'every bot to read what the server wrote');
  }

  async step(): Promise<TickTiming> {
    await this.pre();
    const timing = await this.work();
    await this.post();
    return timing;
  }

  async joinAll(): Promise<void> {
    for (let i = 0; i < 6000 && !this.bots.every((b) => b.welcomed); i++) await this.step();
    if (!this.bots.every((b) => b.welcomed)) throw new Error('not every bot was welcomed');
  }

  async stop(): Promise<void> {
    for (const bot of this.bots) bot.drop();
    if (!this.exited) {
      const closed = new Promise<void>((done) => this.child.once('exit', () => done()));
      await this.call({ cmd: 'stop' }).catch(() => undefined);
      await closed;
    }
    this.seeded.tmp.remove();
  }
}
