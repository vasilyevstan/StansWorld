import { constants } from 'node:fs';
import { mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makePipe, runWatched } from './pipeTesting';

// A test can hold a writer's open until it chooses, to answer the action first.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

let scratch: string;
let pipe: string;

beforeEach(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'sw-pipe-'));
  pipe = path.join(scratch, 'pipe');
  await makePipe(pipe);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.mocked(open).mockReset();
  await rm(scratch, { recursive: true, force: true });
});

// What the helper sees when its writer has connected to a named pipe that something is reading.
const connectedPipe = { stat: async () => ({ isFIFO: () => true }), close: async () => undefined };

/**
 * Every writer the helper opens stays connecting until `letThrough`. `calls` counts the attempts,
 * `connecting` those that are not through yet, and `firstAttempt` settles when the first starts.
 */
function slowWriters() {
  const releases: Array<() => void> = [];
  const tally = { calls: 0, connecting: 0 };
  let started = () => {};
  const firstAttempt = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.mocked(open).mockImplementation(
    () =>
      new Promise((resolve) => {
        tally.calls += 1;
        tally.connecting += 1;
        releases.push(() => {
          tally.connecting -= 1;
          resolve(connectedPipe as never);
        });
        started();
      }) as never,
  );
  return {
    tally,
    firstAttempt,
    letThrough: () => releases.splice(0).forEach((release) => release()),
  };
}

// A reader stuck opening the pipe is freed by a writer of the test's own, which never counts as the helper's.
async function unstick() {
  const { open: real } =
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const writer = await real(pipe, constants.O_WRONLY | constants.O_NONBLOCK).catch(() => undefined);
  await writer?.close();
}

/** What `run` answers, or 'stuck' when the helper freed nothing in time; a reader left stuck is freed either way. */
async function orStuck<T>(run: Promise<T>): Promise<T | 'stuck'> {
  const limit = new AbortController();
  try {
    return await Promise.race([run, sleep(3000, 'stuck' as const, { signal: limit.signal })]);
  } finally {
    limit.abort();
    await unstick();
  }
}

describe('runWatched', () => {
  it('does not say the action waited when it was only slow and nothing was reading the pipe', async () => {
    const outcome = await runWatched(
      pipe,
      async () => {
        await sleep(400);
        return 'done';
      },
      100,
    );
    expect(outcome).toEqual({ result: 'done', waited: false });
  });

  it('frees an action that is stuck opening the pipe for reading, and says it waited', async () => {
    // Were the reader not freed, its open would hold a thread of the test process for ever; the
    // guard turns that into a failed test instead of a run that never ends.
    const guard = setInterval(() => {
      void open(pipe, constants.O_WRONLY | constants.O_NONBLOCK).then(
        (writer) => writer.close(),
        () => undefined,
      );
    }, 1000);
    try {
      const outcome = await runWatched(
        pipe,
        async () => {
          const reader = await open(pipe, 'r');
          await reader.close();
          return 'read it';
        },
        100,
      );
      expect(outcome).toEqual({ result: 'read it', waited: true });
    } finally {
      clearInterval(guard);
    }
  });

  // An attempt that is still connecting when the action answers is waited for and counted, and no
  // other starts once the answer is due.
  it('answers only when the writer that is still connecting is through, and starts no other after the action answered', async () => {
    const writers = slowWriters();
    const running = runWatched(
      pipe,
      async () => {
        await writers.firstAttempt;
        return 'done';
      },
      100,
    );
    await writers.firstAttempt;
    await sleep(200);

    writers.letThrough();
    expect(await running).toEqual({ result: 'done', waited: true });
    const atAnswer = { ...writers.tally };
    await sleep(150);
    expect(atAnswer.connecting).toBe(0);
    expect(writers.tally.calls).toBe(atAnswer.calls);
  });

  it('waits for the writer that is still connecting, and starts no other, when the action fails', async () => {
    const writers = slowWriters();
    let answered = false;
    const running = runWatched(
      pipe,
      async () => {
        await writers.firstAttempt;
        throw new Error('the action failed');
      },
      100,
    ).then(
      () => 'no failure',
      (error: Error) => {
        answered = true;
        return error.message;
      },
    );
    await writers.firstAttempt;
    await sleep(200);
    expect(answered).toBe(false);

    writers.letThrough();
    expect(await running).toBe('the action failed');
    const atAnswer = { ...writers.tally };
    await sleep(150);
    expect(atAnswer.connecting).toBe(0);
    expect(writers.tally.calls).toBe(atAnswer.calls);
  });

  it('starts no attempt before the patience has run out, nor after the action has answered', async () => {
    const outcome = await runWatched(
      pipe,
      async () => {
        await sleep(200);
        return 'done';
      },
      500,
    );
    expect(outcome).toEqual({ result: 'done', waited: false });
    await sleep(700);
    expect(vi.mocked(open)).not.toHaveBeenCalled();
  });

  // A writer can open a plain file whether or not anything reads it; only a named pipe with a reader counts.
  it('does not count a file that is not a named pipe, though a writer can open it', async () => {
    const plain = path.join(scratch, 'plain');
    await writeFile(plain, 'not a pipe');
    const outcome = await runWatched(
      plain,
      async () => {
        await sleep(400);
        return 'done';
      },
      100,
    );
    expect(outcome).toEqual({ result: 'done', waited: false });
  });

  it('does not let an attempt that fails be seen, even when the action answers while it is failing', async () => {
    vi.mocked(open).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(Object.assign(new Error('ENXIO'), { code: 'ENXIO' })), 400);
        }) as never,
    );
    const outcome = await runWatched(
      pipe,
      async () => {
        await sleep(300);
        return 'done';
      },
      100,
    );
    expect(outcome).toEqual({ result: 'done', waited: false });
  });

  it('keeps trying: a reader that starts waiting after the first attempts found nobody is freed too', async () => {
    const late = async () => {
      await sleep(400);
      const reader = await open(pipe, 'r');
      await reader.close();
      return 'read it';
    };
    expect(await orStuck(runWatched(pipe, late, 100))).toEqual({ result: 'read it', waited: true });
  });

  it('keeps watching after it freed a reader: the next reader is freed too', async () => {
    const twice = async () => {
      for (let round = 0; round < 2; round += 1) {
        const reader = await open(pipe, 'r');
        await reader.close();
        await sleep(150);
      }
      return 'read twice';
    };
    expect(await orStuck(runWatched(pipe, twice, 100))).toEqual({
      result: 'read twice',
      waited: true,
    });
  });

  // The writer opens whatever the path leads to, so a link to a named pipe is a pipe.
  it('frees a reader that is stuck on a link to a named pipe', async () => {
    const link = path.join(scratch, 'link');
    await symlink(pipe, link);
    const viaLink = async () => {
      const reader = await open(link, 'r');
      await reader.close();
      return 'read it';
    };
    expect(await orStuck(runWatched(link, viaLink, 100))).toEqual({
      result: 'read it',
      waited: true,
    });
  });

  it.each([[false], [0], [''], [null], [undefined]])(
    'returns %j exactly as the action answered it',
    async (answer) => {
      expect(await runWatched(pipe, async () => answer, 5000)).toStrictEqual({
        result: answer,
        waited: false,
      });
    },
  );

  it('fails with the very error the action failed with', async () => {
    const failure = new Error('the action failed');
    await expect(
      runWatched(
        pipe,
        async () => {
          throw failure;
        },
        5000,
      ),
    ).rejects.toBe(failure);
  });
});

// In this block the clock is fake and every open is scripted, so a slow or busy machine cannot
// make these fail, whatever the margins of the real-time tests above.
describe('runWatched on fake timers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Unless a test says otherwise nobody reads the pipe, so a writer is refused at once.
    vi.mocked(open).mockRejectedValue(Object.assign(new Error('ENXIO'), { code: 'ENXIO' }));
  });

  const opens = () => vi.mocked(open).mock.calls.length;
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  /** Starts the helper on an action that the test answers or fails itself. */
  function watch(patience?: number, target: string | (() => string | undefined) = pipe) {
    let answer: (value: unknown) => void = () => {};
    let fail: (error: Error) => void = () => {};
    const action = new Promise<unknown>((resolve, reject) => {
      answer = resolve;
      fail = reject;
    });
    let state: 'pending' | 'answered' | 'failed' = 'pending';
    let outcome: unknown;
    const done = runWatched(target, () => action, patience).then(
      (value) => {
        state = 'answered';
        outcome = value;
      },
      (error: unknown) => {
        state = 'failed';
        outcome = error;
      },
    );
    return { answer, fail, done, settled: () => state, outcome: () => outcome };
  }
  type Watched = ReturnType<typeof watch>;

  const handle = (isFIFO: boolean) =>
    ({ stat: async () => ({ isFIFO: () => isFIFO }), close: async () => undefined }) as never;

  it('waits 3 seconds by default before it tries, and then tries every 50 ms', async () => {
    const run = watch();
    await pass(2999);
    expect(opens()).toBe(0);
    await pass(51);
    expect(opens()).toBe(1);
    await pass(150);
    expect(opens()).toBe(4);
    run.answer('done');
    await run.done;
  });

  it('starts no attempt before the patience has run out', async () => {
    const run = watch(500);
    await pass(549);
    expect(opens()).toBe(0);
    await pass(1);
    expect(opens()).toBe(1);
    run.answer('done');
    await run.done;
  });

  it.each([
    ['answers', (run: Watched) => run.answer('done')],
    ['fails', (run: Watched) => run.fail(new Error('the action failed'))],
  ])('leaves no timer armed and starts no attempt once the action %s', async (_verb, settle) => {
    const run = watch(100);
    await pass(160);
    expect(opens()).toBe(1);
    settle(run);
    await run.done;
    expect(vi.getTimerCount()).toBe(0);
    await pass(10_000);
    expect(opens()).toBe(1);
  });

  it('leaves no timer armed when the action answers before the patience has run out', async () => {
    const run = watch(1000);
    await pass(10);
    run.answer('done');
    await run.done;
    expect(vi.getTimerCount()).toBe(0);
    await pass(10_000);
    expect(opens()).toBe(0);
  });

  // Four ticks come while the first writer is still connecting. The helper skips them; one that
  // queued them would start three more writers after the action had already answered.
  it.each([
    ['answers', (run: Watched) => run.answer('done'), { result: 'done', waited: true }],
    [
      'fails',
      (run: Watched) => run.fail(new Error('the action failed')),
      new Error('the action failed'),
    ],
  ])(
    'queues no writer behind one that is still connecting, so none starts after the action %s',
    async (_verb, settle, expected) => {
      let release = () => {};
      vi.mocked(open).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(handle(true));
          }) as never,
      );
      vi.mocked(open).mockImplementation(async () => handle(true));
      const run = watch(100);
      await pass(300);
      expect(opens()).toBe(1);

      settle(run);
      await pass(0);
      expect(run.settled()).toBe('pending');
      release();
      await run.done;
      expect(run.outcome()).toEqual(expected);
      expect(opens()).toBe(1);
    },
  );

  it.each([
    ['its close works', false],
    ['its close fails', true],
  ])(
    'examines and closes each writer it connected once, and counts it when %s',
    async (_name, closeFails) => {
      const writers: Array<{ examined: number; closed: number }> = [];
      vi.mocked(open).mockImplementation(async () => {
        const seen = { examined: 0, closed: 0 };
        writers.push(seen);
        return {
          stat: async () => {
            seen.examined += 1;
            return { isFIFO: () => true };
          },
          close: () => {
            seen.closed += 1;
            return closeFails ? Promise.reject(new Error('EIO')) : Promise.resolve();
          },
        } as never;
      });
      const run = watch(100);
      await pass(300);
      run.answer('done');
      await run.done;
      expect(run.outcome()).toEqual({ result: 'done', waited: true });
      expect(writers.map((seen) => [seen.examined, seen.closed])).toEqual(Array(4).fill([1, 1]));
    },
  );

  it('closes a writer it could not examine, and does not count it', async () => {
    let closed = 0;
    vi.mocked(open).mockImplementation(
      async () =>
        ({
          stat: () => Promise.reject(new Error('EIO')),
          close: async () => {
            closed += 1;
          },
        }) as never,
    );
    const run = watch(100);
    await pass(160);
    run.answer('done');
    await run.done;
    expect(run.outcome()).toEqual({ result: 'done', waited: false });
    expect(closed).toBe(1);
  });

  it('answers only after the writer it connected has been closed', async () => {
    let finishClosing = () => {};
    vi.mocked(open).mockImplementationOnce(
      async () =>
        ({
          stat: async () => ({ isFIFO: () => true }),
          close: () =>
            new Promise<void>((resolve) => {
              finishClosing = resolve;
            }),
        }) as never,
    );
    const run = watch(100);
    await pass(160);
    run.answer('done');
    await pass(0);
    expect(run.settled()).toBe('pending');
    finishClosing();
    await run.done;
    expect(run.outcome()).toEqual({ result: 'done', waited: true });
  });

  // The handle says what the writer connected to; the path may be something else by then.
  it('asks the handle it opened what it is, not the path: a pipe by name but not by handle is no reader', async () => {
    vi.mocked(open).mockImplementation(async () => handle(false));
    const run = watch(100, pipe);
    await pass(160);
    run.answer('done');
    await run.done;
    expect(run.outcome()).toEqual({ result: 'done', waited: false });
  });

  it('asks the handle it opened what it is, not the path: a plain file by name but a pipe by handle is a reader', async () => {
    const plain = path.join(scratch, 'plain');
    await writeFile(plain, 'not a pipe');
    vi.mocked(open).mockImplementation(async () => handle(true));
    const run = watch(100, plain);
    await pass(160);
    run.answer('done');
    await run.done;
    expect(run.outcome()).toEqual({ result: 'done', waited: true });
  });

  it('keeps what it counted: a later writer that finds no pipe does not undo it', async () => {
    vi.mocked(open).mockImplementationOnce(async () => handle(true));
    vi.mocked(open).mockImplementation(async () => handle(false));
    const run = watch(100);
    await pass(300);
    expect(opens()).toBe(4);
    run.answer('done');
    await run.done;
    expect(run.outcome()).toEqual({ result: 'done', waited: true });
  });

  it('asks where the pipe is once per attempt, and opens nothing while there is none', async () => {
    let made = false;
    const where = vi.fn(() => (made ? pipe : undefined));
    const run = watch(100, where);
    await pass(200);
    expect(where).toHaveBeenCalledTimes(2);
    expect(opens()).toBe(0);
    made = true;
    await pass(100);
    expect(where).toHaveBeenCalledTimes(4);
    expect(opens()).toBe(2);
    run.answer('done');
    await run.done;
  });
});
