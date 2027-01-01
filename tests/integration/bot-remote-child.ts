import { performance, PerformanceObserver } from 'node:perf_hooks';
import type { Socket } from 'node:net';
import { gcInside } from '../../tools/bots';
import { startWs } from './ws-harness';

// The server half of the out-of-process tick measurement: the real composed server on its own
// process, on the injected clock and a manual scheduler, driven by commands over IPC from the
// process that holds the bots. Every reply is a small JSON object; the timing is taken here, so
// bot garbage and bot CPU are never inside the measured tick.

type Command =
  | {
      id: number;
      cmd: 'start';
      dbPath: string;
      maxAwake: number;
      slowTickMs?: number;
      skipTick?: boolean;
    }
  | { id: number; cmd: 'advance'; ms: number }
  | { id: number; cmd: 'work' }
  | { id: number; cmd: 'stats' }
  | { id: number; cmd: 'stop' };

const sockets: Socket[] = [];
let fx: Awaited<ReturnType<typeof startWs>> | undefined;
const observer = new PerformanceObserver(() => undefined);
observer.observe({ entryTypes: ['gc'] });
let advanceMs = 0;
let ticks = 0;
let skipTick = false;

const reply = (id: number, body: object): void => {
  process.send?.({ id, ...body });
};

async function handle(message: Command): Promise<void> {
  if (message.cmd === 'start') {
    fx = await startWs({ dbPath: message.dbPath, maxAwake: message.maxAwake });
    fx.app.server.on('upgrade', (_req, socket) => sockets.push(socket as Socket));
    const room = fx.app.room;
    const real = room.advance.bind(room);
    const slowTickMs = message.slowTickMs ?? 0;
    skipTick = message.skipTick ?? false;
    room.advance = (now: number): void => {
      ticks += 1;
      const start = performance.now();
      while (performance.now() - start < slowTickMs) {
        /* negative control: a slow tick inside the timed window */
      }
      real(now);
      advanceMs = performance.now() - start;
    };
    reply(message.id, { url: fx.url('/ws'), period: fx.sched.periods()[0], now: fx.clock.now() });
    return;
  }
  if (!fx) throw new Error('not started');
  if (message.cmd === 'advance') {
    fx.clock.advance(message.ms);
    reply(message.id, { now: fx.clock.now() });
  } else if (message.cmd === 'work') {
    observer.takeRecords();
    ticks = 0;
    const start = performance.now();
    if (!skipTick) fx.sched.fire(fx.sched.periods()[0]);
    const whole = performance.now() - start;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const gc = gcInside(observer.takeRecords(), start, start + whole);
    reply(message.id, { whole, advance: advanceMs, gc, ticks });
  } else if (message.cmd === 'stats') {
    reply(message.id, {
      framesReceived: fx.app.net.inspect().reduce((n, s) => n + s.framesReceived, 0),
      bytesWritten: sockets.map((socket) => socket.bytesWritten),
    });
  } else {
    await fx.stop();
    reply(message.id, {});
    process.exit(0);
  }
}

process.on('message', (message: Command) => {
  handle(message).catch((error: unknown) => {
    reply(message.id, { error: String(error) });
  });
});
process.send?.({ id: 0, ready: true });
