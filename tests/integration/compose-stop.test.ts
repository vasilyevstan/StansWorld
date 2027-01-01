import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestClock } from '../../apps/server/src/clock';
import { compose, type Composed } from '../../apps/server/src/compose';
import { INACTIVE_TTL_MS, type Scheduler } from '../../apps/server/src/expiry';
import { makeTempDir, type TempDir } from '../../apps/server/src/testing';
import { ORIGIN } from './harness';

// stop() always finishes its cleanup and rejects with the FIRST error, whatever that error is.

let tmp: TempDir | undefined;
let app: Composed | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (app) {
    app.server.closeAllConnections();
    if (app.server.listening) app.server.close();
  }
  app = undefined;
  tmp?.remove();
  tmp = undefined;
});

const noop: Scheduler = { every: () => ({ stop: () => undefined }) };
// A timer handle that counts its stop() calls and can throw from them.
const timer = (error?: Error) => {
  const stop = vi.fn(() => {
    if (error) throw error;
  });
  const scheduler: Scheduler = { every: () => ({ stop }) };
  return { scheduler, stop };
};

async function start(schedulers: { purge?: Scheduler; net?: Scheduler } = {}): Promise<Composed> {
  tmp = makeTempDir('stop-');
  app = compose({
    config: { inactiveTtlMs: INACTIVE_TTL_MS, maxAwake: 32, allowedOrigins: [ORIGIN] },
    clock: new TestClock(),
    dbPath: tmp.file('stansworld.sqlite'),
    purgeScheduler: schedulers.purge ?? noop,
    netScheduler: schedulers.net ?? noop,
    log: () => undefined,
  });
  await new Promise<void>((resolve) => app!.server.listen(0, '127.0.0.1', resolve));
  return app;
}

const storeClosed = (a: Composed): boolean => {
  try {
    a.store.getCharacter(1);
    return false;
  } catch {
    return true;
  }
};

describe('a timer whose stop() throws does not leave the server half stopped', () => {
  it.each([
    ['the purge timer', 'purge' as const, 'net' as const],
    ['the net timer', 'net' as const, 'purge' as const],
  ])(
    '%s: the other timer is still stopped, HTTP closes, the room shuts down, the store closes, stop() rejects with it',
    async (_n, which, other) => {
      const failing = timer(new Error(`${which} stop failed`));
      const fine = timer();
      const a = await start({ [which]: failing.scheduler, [other]: fine.scheduler });
      const shutdown = vi.spyOn(a.room, 'shutdown');
      const stopped = a.stop();
      await expect(stopped).rejects.toThrow(`${which} stop failed`);
      expect(a.stop()).toBe(stopped);
      expect(failing.stop).toHaveBeenCalledTimes(1);
      expect(fine.stop).toHaveBeenCalledTimes(1);
      expect(a.server.listening).toBe(false);
      expect(shutdown).toHaveBeenCalledTimes(1);
      expect(storeClosed(a)).toBe(true);
    },
  );

  it('when both timers throw, both are stopped and the first one (purge) is the error reported', async () => {
    const purge = timer(new Error('purge stop failed'));
    const net = timer(new Error('net stop failed'));
    const a = await start({ purge: purge.scheduler, net: net.scheduler });
    await expect(a.stop()).rejects.toThrow('purge stop failed');
    expect(purge.stop).toHaveBeenCalledTimes(1);
    expect(net.stop).toHaveBeenCalledTimes(1);
    expect(a.server.listening).toBe(false);
    expect(storeClosed(a)).toBe(true);
  });
});

describe('a falsy first error is still the one stop() rejects with', () => {
  it.each([[undefined], [null], [0], [''], [false]])('%j', async (value) => {
    const a = await start();
    vi.spyOn(a.room, 'shutdown').mockImplementationOnce(() => {
      throw value;
    });
    // A later failure must not replace it.
    vi.spyOn(a.net, 'closeAll').mockRejectedValueOnce(new Error('close failed'));
    const stopped = a.stop();
    await expect(stopped).rejects.toBe(value);
    expect(a.server.listening).toBe(false);
    expect(storeClosed(a)).toBe(true);
  });
});
