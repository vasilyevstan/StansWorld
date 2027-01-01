import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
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

  // The first attempt to free the reader is still connecting when the action answers, and later
  // attempts have come and gone since: the answer has to wait for it and count it.
  it('counts a writer that is still connecting when the action answers', async () => {
    let connect = () => {};
    vi.mocked(open).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          connect = () => resolve(connectedPipe as never);
        }) as never,
    );
    setTimeout(() => connect(), 600);

    const outcome = await runWatched(
      pipe,
      async () => {
        await sleep(300);
        return 'done';
      },
      100,
    );
    expect(outcome).toEqual({ result: 'done', waited: true });
  });

  // An attempt that is still connecting when the action answers is waited for, and no other starts
  // once the answer is due, however many intervals came and went in between.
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

  it('closes every writer it connected, and counts it even when closing fails', async () => {
    let connected = 0;
    let closed = 0;
    vi.mocked(open).mockImplementation(async () => {
      connected += 1;
      return {
        ...connectedPipe,
        close: () => {
          closed += 1;
          return Promise.reject(new Error('EIO'));
        },
      } as never;
    });
    const outcome = await runWatched(
      pipe,
      async () => {
        await sleep(300);
        return 'done';
      },
      100,
    );
    expect(outcome).toEqual({ result: 'done', waited: true });
    expect(connected).toBeGreaterThan(0);
    expect(closed).toBe(connected);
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
});
