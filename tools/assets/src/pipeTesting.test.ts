import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makePipe, runWatched } from './pipeTesting';

let scratch: string;
let pipe: string;

beforeEach(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'sw-pipe-'));
  pipe = path.join(scratch, 'pipe');
  await makePipe(pipe);
});
afterEach(async () => {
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
});
