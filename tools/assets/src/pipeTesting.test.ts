import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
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
          connect = () => resolve({ close: async () => undefined } as never);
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
});
