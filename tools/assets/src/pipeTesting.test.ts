import { constants } from 'node:fs';
import { mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
  // A reader the helper failed to free would hold a thread of the test process for ever. Its test
  // ends on its own timeout, and this frees the reader so that the run can end too. There is no
  // guard inside a test that could win a race against the helper on a slow machine.
  await unstick();
  vi.mocked(open).mockReset();
  await rm(scratch, { recursive: true, force: true });
});

// What the helper sees when its writer has connected to a named pipe that something is reading.
const connectedPipe = { stat: async () => ({ isFIFO: () => true }), close: async () => undefined };

// An error as Node reports it: a message and a `code`.
const coded = (code: string) => Object.assign(new Error(code), { code });

/**
 * Every writer the helper opens stays connecting until `letThrough` (it connects) or `refuse` (it
 * finds nobody reading, ENXIO). `calls` counts the attempts, `connecting` those that are not
 * settled yet, and `firstAttempt` settles when the first starts.
 */
function slowWriters() {
  const settlers: Array<{ through: () => void; refuse: () => void }> = [];
  const tally = { calls: 0, connecting: 0 };
  let started = () => {};
  const firstAttempt = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.mocked(open).mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        tally.calls += 1;
        tally.connecting += 1;
        settlers.push({
          through: () => {
            tally.connecting -= 1;
            resolve(connectedPipe as never);
          },
          refuse: () => {
            tally.connecting -= 1;
            reject(Object.assign(new Error('ENXIO'), { code: 'ENXIO' }));
          },
        });
        started();
      }) as never,
  );
  return {
    tally,
    firstAttempt,
    letThrough: () => settlers.splice(0).forEach((settler) => settler.through()),
    refuse: () => settlers.splice(0).forEach((settler) => settler.refuse()),
  };
}

// A reader stuck opening the pipe is freed by a writer of the test's own, which never counts as the helper's.
async function unstick() {
  const { open: real } =
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const writer = await real(pipe, constants.O_WRONLY | constants.O_NONBLOCK).catch(() => undefined);
  await writer?.close();
}

/**
 * Lets every open through to the real thing and says when the first one has started, so that an
 * action can wait for the helper's first attempt instead of guessing how long it takes.
 */
async function watchOpens() {
  const { open: real } =
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let started = () => {};
  const firstAttempt = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.mocked(open).mockImplementation(((...args: Parameters<typeof real>) => {
    started();
    return real(...args);
  }) as never);
  return { firstAttempt };
}

// Taken at load, before any test installs fake timers, so the block that fakes them can still give
// the real event loop one turn.
const realImmediate = globalThis.setImmediate;

/**
 * Runs `during`, gives the event loop one real turn, and returns every rejection that nobody
 * handled in that time: a failing attempt of the helper must be swallowed, not left to reject
 * alone (which fails the whole run, but no test by name).
 */
async function unhandledDuring(during: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const record = (reason: unknown) => {
    seen.push(reason);
  };
  process.on('unhandledRejection', record);
  try {
    await during();
    await new Promise<void>((resolve) => realImmediate(resolve));
  } finally {
    process.off('unhandledRejection', record);
  }
  return seen;
}

describe('runWatched', () => {
  it('does not say the action waited when it was only slow and nothing was reading the pipe', async () => {
    const watched = await watchOpens();
    const outcome = await runWatched(
      pipe,
      async () => {
        // The helper did try, and found nobody reading: the run is slow, not stuck.
        await watched.firstAttempt;
        return 'done';
      },
      100,
    );
    expect(outcome).toEqual({ result: 'done', waited: false });
  });

  it('frees an action that is stuck opening the pipe for reading, and says it waited', async () => {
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

  // A writer can open a plain file whether or not anything reads it; only a named pipe with a reader counts.
  it('does not count a file that is not a named pipe, though a writer can open it, and leaves it as it was', async () => {
    const plain = path.join(scratch, 'plain');
    await writeFile(plain, 'not a pipe');
    const watched = await watchOpens();
    const outcome = await runWatched(
      plain,
      async () => {
        await watched.firstAttempt;
        return 'done';
      },
      100,
    );
    expect(outcome).toEqual({ result: 'done', waited: false });
    expect(vi.mocked(open)).toHaveBeenCalledWith(plain, constants.O_WRONLY | constants.O_NONBLOCK);
    expect(await readFile(plain, 'utf8')).toBe('not a pipe');
  });

  it('does not count an attempt that fails, even when the action answers while it is failing', async () => {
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
    writers.refuse();
    expect(await running).toEqual({ result: 'done', waited: false });
    expect(writers.tally.calls).toBe(1);
  });

  it('keeps trying: a reader that starts waiting after the first attempts found nobody is freed too', async () => {
    const late = async () => {
      await sleep(400);
      const reader = await open(pipe, 'r');
      await reader.close();
      return 'read it';
    };
    expect(await runWatched(pipe, late, 100)).toEqual({ result: 'read it', waited: true });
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
    expect(await runWatched(pipe, twice, 100)).toEqual({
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
    expect(await runWatched(link, viaLink, 100)).toEqual({
      result: 'read it',
      waited: true,
    });
  });

  // What the action answered, or failed with, is handed on as it is: the same value, not a copy.
  it.each([
    ['false', false],
    ['0', 0],
    ['minus zero', -0],
    ['an empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['an object', { nested: [1, 2] }],
    ['an array', [1, 2]],
  ])('returns %s exactly as the action answered it', async (_name, answer) => {
    const outcome = await runWatched(pipe, async () => answer, 5000);
    expect(outcome).toStrictEqual({ result: answer, waited: false });
    expect(outcome.result).toBe(answer);
  });

  it.each([
    ['an Error', new Error('the action failed')],
    ['0', 0],
    ['an empty string', ''],
    ['null', null],
    ['undefined', undefined],
    ['an object', { code: 'EFAIL' }],
  ])('fails with the very value the action failed with: %s', async (_name, failure) => {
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

  const handle = (isFIFO: boolean, closes = { count: 0 }) =>
    ({
      stat: async () => ({ isFIFO: () => isFIFO }),
      close: async () => {
        closes.count += 1;
      },
    }) as never;

  // The pipe is given as a path or as a lookup that says where it is, and the helper treats both alike.
  describe.each<[string, (at: string) => string | (() => string)]>([
    ['a path', (at) => at],
    ['a lookup', (at) => () => at],
  ])('with the pipe given as %s', (_form, given) => {
    const watchPipe = (patience?: number) => watch(patience, given(pipe));

    it('waits 3 seconds by default before it tries, and then tries every 50 ms', async () => {
      const run = watchPipe();
      await pass(3049);
      expect(opens()).toBe(0);
      await pass(1);
      expect(opens()).toBe(1);
      await pass(150);
      expect(opens()).toBe(4);
      run.answer('done');
      await run.done;
    });

    it('starts no attempt before the patience has run out', async () => {
      const run = watchPipe(500);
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
      const run = watchPipe(100);
      await pass(160);
      expect(opens()).toBe(1);
      settle(run);
      await run.done;
      expect(vi.getTimerCount()).toBe(0);
      await pass(10_000);
      expect(opens()).toBe(1);
    });

    it('leaves no timer armed when the action answers before the patience has run out', async () => {
      const run = watchPipe(1000);
      await pass(10);
      run.answer('done');
      await run.done;
      expect(vi.getTimerCount()).toBe(0);
      await pass(10_000);
      expect(opens()).toBe(0);
    });

    it('leaves no timer armed when the action fails before the patience has run out', async () => {
      const failure = new Error('the action failed early');
      const run = watchPipe(1000);
      await pass(10);
      run.fail(failure);
      await run.done;
      expect(run.outcome()).toBe(failure);
      expect(vi.getTimerCount()).toBe(0);
      await pass(10_000);
      expect(opens()).toBe(0);
    });

    // An action that throws before it has returned anything fails the helper the same way.
    it('leaves no timer armed when the action throws before it has returned anything', async () => {
      const failure = new Error('the action threw at once');
      const outcome = await runWatched(
        given(pipe),
        () => {
          throw failure;
        },
        1000,
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(outcome).toBe(failure);
      expect(vi.getTimerCount()).toBe(0);
      await pass(10_000);
      expect(opens()).toBe(0);
    });

    // A path goes to the system as it is written: `..` means the parent of what the part before it
    // really is, and a link can make that another folder than the text names.
    it.each([
      ['a parent step behind a folder that may be a link', '/base/link/../pipe'],
      ['two parent steps', '/a/b/../../pipe'],
      ['a current-folder step', './pipe'],
      ['doubled separators', '/some//folder///pipe'],
    ])('opens a path with %s exactly as it is written', async (_name, written) => {
      const run = watch(100, given(written));
      await pass(160);
      expect(vi.mocked(open).mock.calls).toEqual([
        [written, constants.O_WRONLY | constants.O_NONBLOCK],
      ]);
      run.answer('done');
      await run.done;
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
        const run = watchPipe(100);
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
      const run = watchPipe(100);
      await pass(160);
      run.answer('done');
      await pass(0);
      expect(run.settled()).toBe('pending');
      finishClosing();
      await run.done;
      expect(run.outcome()).toEqual({ result: 'done', waited: true });
    });
  });

  it('takes an explicit patience of 0 as 0, not as the default: it tries at the first tick', async () => {
    const run = watch(0);
    await pass(49);
    expect(opens()).toBe(0);
    await pass(2);
    expect(opens()).toBe(1);
    run.answer('done');
    await run.done;
  });

  it('opens the path it is given as it is given, for writing and without blocking, and nothing else', async () => {
    const relative = path.join('some', 'folder', 'pipe');
    const run = watch(100, relative);
    await pass(160);
    expect(vi.mocked(open).mock.calls).toEqual([
      [relative, constants.O_WRONLY | constants.O_NONBLOCK],
    ]);
    run.answer('done');
    await run.done;
  });

  it('runs the action at once and only once', async () => {
    const action = vi.fn(async () => 'done');
    const done = runWatched(pipe, action, 100);
    expect(action).toHaveBeenCalledTimes(1);
    await pass(1000);
    expect(await done).toEqual({ result: 'done', waited: false });
    expect(action).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledWith();
  });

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
            return closeFails ? Promise.reject(coded('EIO')) : Promise.resolve();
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

  // The handle says what the writer connected to; the path may be something else by then.
  it('asks the handle it opened what it is, not the path: a pipe by name but not by handle is no reader, and is closed', async () => {
    const closes = { count: 0 };
    vi.mocked(open).mockImplementation(async () => handle(false, closes));
    const run = watch(100, pipe);
    await pass(160);
    run.answer('done');
    await run.done;
    expect(run.outcome()).toEqual({ result: 'done', waited: false });
    expect(opens()).toBe(1);
    expect(closes.count).toBe(1);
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

  // One attempt as a test scripts it: where the lookup says the pipe is (undefined: the code under
  // test has not made it yet) and what opening that path gives.
  interface Writer {
    examined: number;
    closed: number;
  }
  interface Try {
    at: string | undefined;
    /** The lookup fails instead of answering. */
    lookupFails?: true;
    opens?: (writers: Writer[]) => Promise<never>;
  }
  const noPipeYet: Try = { at: undefined };
  const lookupFails: Try = { at: undefined, lookupFails: true };
  const refused = (at: string, code: string): Try => ({
    at,
    opens: () => Promise.reject(coded(code)),
  });
  // A writer that opened `at`: a named pipe unless `pipe` is false; it can fail to say what it is, or to close.
  const writerOn = (
    at: string,
    how: { pipe?: boolean; stat?: 'fails' | 'throws'; close?: 'fails' } = {},
  ): Try => ({
    at,
    opens: async (writers) => {
      const seen = { examined: 0, closed: 0 };
      writers.push(seen);
      return {
        stat: async () => {
          seen.examined += 1;
          if (how.stat === 'fails') throw new Error('EIO');
          return {
            isFIFO: () => {
              if (how.stat === 'throws') throw new Error('EIO');
              return how.pipe ?? true;
            },
          };
        },
        close: async () => {
          seen.closed += 1;
          if (how.close === 'fails') throw coded('EIO');
        },
      } as never;
    },
  });

  /**
   * Runs the helper through `tries`, one attempt per tick, and answers after the last. It says what
   * the helper returned, every `open` it made (path and flags), in order, and what happened to each
   * writer it opened.
   */
  async function through(tries: Try[]) {
    let turn = -1;
    const writers: Writer[] = [];
    vi.mocked(open).mockImplementation((async () => tries[turn]?.opens?.(writers)) as never);
    const run = watch(100, () => {
      const next = tries[(turn += 1)];
      if (next?.lookupFails) throw new Error('the staging folder is not there yet');
      return next?.at;
    });
    await pass(100 + 50 * tries.length);
    run.answer('done');
    await run.done;
    return { outcome: run.outcome(), opened: vi.mocked(open).mock.calls, writers };
  }

  const first = path.join('first', 'pipe');
  const second = path.join('second', 'pipe');
  const forWriting = (...paths: string[]) =>
    paths.map((target) => [target, constants.O_WRONLY | constants.O_NONBLOCK]);
  // Everything an attempt can find that is not a reader.
  const notReaders: Array<[string, (at: string) => Try]> = [
    ['a plain file', (at) => writerOn(at, { pipe: false })],
    ['nobody reading (ENXIO)', (at) => refused(at, 'ENXIO')],
    ['no access (EACCES)', (at) => refused(at, 'EACCES')],
    ['a folder (EISDIR)', (at) => refused(at, 'EISDIR')],
    ['a pipe that is gone (ENOENT)', (at) => refused(at, 'ENOENT')],
    ['a writer whose stat fails', (at) => writerOn(at, { stat: 'fails' })],
    ['a writer whose isFIFO fails', (at) => writerOn(at, { stat: 'throws' })],
    ['no pipe yet', () => noPipeYet],
    ['a failing lookup', () => lookupFails],
  ];
  const once = (writers: Writer[]) => writers.map(() => ({ examined: 1, closed: 1 }));

  it.each(notReaders)('does not count an attempt that finds %s', async (_name, attempt) => {
    const { outcome, writers } = await through([attempt(first)]);
    expect(outcome).toEqual({ result: 'done', waited: false });
    expect(writers).toEqual(once(writers));
  });

  it.each(notReaders)(
    'keeps what it counted: a later attempt that finds %s does not undo it',
    async (_name, attempt) => {
      const { outcome, writers } = await through([writerOn(first), attempt(first)]);
      expect(outcome).toEqual({ result: 'done', waited: true });
      expect(writers).toEqual(once(writers));
    },
  );

  it('keeps what it counted through every kind of attempt that is not a reader, one after the other', async () => {
    const { outcome } = await through([
      writerOn(first),
      ...notReaders.map(([, attempt]) => attempt(first)),
    ]);
    expect(outcome).toEqual({ result: 'done', waited: true });
  });

  it('keeps what it counted when a plain file follows two readers', async () => {
    const { outcome } = await through([
      writerOn(first),
      writerOn(first),
      writerOn(first, { pipe: false }),
    ]);
    expect(outcome).toEqual({ result: 'done', waited: true });
  });

  // The lookup is the only word on where the pipe is, asked afresh at every attempt; only undefined means there is none.
  it.each([
    [
      'made, lost and made again somewhere else',
      [writerOn(first), noPipeYet, writerOn(second, { pipe: false })],
      [first, second],
    ],
    [
      'replaced before the first ever connected',
      [refused(first, 'ENXIO'), writerOn(second)],
      [first, second],
    ],
    ['lost for good', [writerOn(first), noPipeYet, noPipeYet], [first]],
    ['an empty path, a path like any other', [writerOn('')], ['']],
    ['found after a lookup that failed', [lookupFails, writerOn(first)], [first]],
    [
      'found somewhere else after a lookup failed once it had connected',
      [writerOn(first), lookupFails, writerOn(second, { pipe: false })],
      [first, second],
    ],
  ])(
    'follows a pipe that is %s: it opens what the lookup says now',
    async (_name, tries, paths) => {
      const { outcome, opened, writers } = await through(tries);
      expect(opened).toEqual(forWriting(...paths));
      expect(outcome).toEqual({ result: 'done', waited: true });
      expect(writers).toEqual(once(writers));
    },
  );

  it('watches each call on its own: a writer that is still connecting holds no other call back, and stopping one leaves the other running', async () => {
    let connect = () => {};
    vi.mocked(open).mockImplementation((async (target: string) =>
      target === 'one'
        ? new Promise((resolve) => {
            connect = () => resolve(handle(true));
          })
        : handle(false)) as never);
    const opensOf = (target: string) =>
      vi.mocked(open).mock.calls.filter(([opened]) => opened === target).length;
    const one = watch(100, 'one');
    const two = watch(100, 'two');
    await pass(260);
    expect([opensOf('one'), opensOf('two')]).toEqual([1, 3]);

    connect();
    one.answer('done');
    await one.done;
    expect(one.outcome()).toEqual({ result: 'done', waited: true });
    await pass(200);
    expect([opensOf('one'), opensOf('two')]).toEqual([1, 7]);

    two.answer('done');
    await two.done;
    expect(two.outcome()).toEqual({ result: 'done', waited: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  // The calls share a path but nothing else: a writer of one that is still connecting is no reason
  // for the other to wait, and stopping one leaves the other trying.
  it('watches each call on its own also when both watch the same path', async () => {
    let connect = () => {};
    vi.mocked(open).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          connect = () => resolve(handle(true));
        }) as never,
    );
    vi.mocked(open).mockImplementation(async () => handle(false));
    const one = watch(100, pipe);
    const two = watch(100, pipe);
    // One's first writer stays connecting; two tries at 150, 200 and 250 ms all the same.
    await pass(260);
    expect(opens()).toBe(4);

    one.answer('done');
    await pass(0);
    expect(one.settled()).toBe('pending');
    connect();
    await one.done;
    expect(one.outcome()).toEqual({ result: 'done', waited: true });
    await pass(100);
    expect(opens()).toBe(6);

    two.answer('done');
    await two.done;
    expect(two.outcome()).toEqual({ result: 'done', waited: false });
    expect(vi.getTimerCount()).toBe(0);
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

  it('takes a failing lookup of the pipe as nothing to free, and still lets the action answer', async () => {
    const where = vi.fn((): string => {
      throw new Error('the staging folder is not there yet');
    });
    const unhandled = await unhandledDuring(async () => {
      const run = watch(100, where);
      await pass(300);
      expect(where).toHaveBeenCalledTimes(4);
      expect(opens()).toBe(0);
      run.answer('done');
      await run.done;
      expect(run.outcome()).toEqual({ result: 'done', waited: false });
    });
    expect(unhandled).toEqual([]);
  });

  it('takes any failure of an attempt as no reader, not only ENXIO, and still lets the action answer', async () => {
    vi.mocked(open).mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    const unhandled = await unhandledDuring(async () => {
      const run = watch(100);
      await pass(300);
      expect(opens()).toBe(4);
      run.answer('done');
      await run.done;
      expect(run.outcome()).toEqual({ result: 'done', waited: false });
    });
    expect(unhandled).toEqual([]);
  });

  // Whatever an attempt fails with is swallowed, whether or not an earlier one already found a reader.
  it('takes every failure after a counted reader as no reader too, and leaves nothing unhandled', async () => {
    const unhandled = await unhandledDuring(async () => {
      const { outcome, opened } = await through([
        writerOn(first),
        refused(first, 'EACCES'),
        refused(first, 'EIO'),
        refused(first, 'EISDIR'),
        lookupFails,
        writerOn(first, { pipe: false }),
      ]);
      expect(outcome).toEqual({ result: 'done', waited: true });
      expect(opened).toEqual(forWriting(first, first, first, first, first));
    });
    expect(unhandled).toEqual([]);
  });
});
