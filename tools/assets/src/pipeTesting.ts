import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** A named pipe at `file`. */
export async function makePipe(file: string): Promise<void> {
  await run('mkfifo', [file]);
}

/**
 * Run `action`, which reads a named pipe among other things, and say whether it got through by
 * itself. Opening a named pipe to read it waits for a writer, and code that waits for ever never
 * reports anything, so a reader that is still stuck after `patience` ms is freed by a writer that
 * opens the pipe and closes it at once: a failing test ends with `waited: true` and something to
 * read, not with a thread of the test process that never comes back. `waited` is true only when
 * such a writer did connect to a named pipe, that is, when something had the pipe open to read it;
 * an action that was merely slow, that never opened the pipe, or whose path is a plain file (a
 * writer can open that whether or not anything reads it) has `waited: false`. (A reader that has
 * the pipe open only for a moment counts as a reader too, but the helper starts after `patience`
 * and tries every 50 ms, so that takes a slow run and bad luck.) There is one attempt at a time,
 * and the helper stops trying as soon as the action has answered or failed; the answer waits for
 * the attempt that is still connecting, so nothing of the helper runs on after it. `pipe` may be a
 * function that says where the pipe is once the code under test has made it (a staging folder's
 * name is random); undefined means there is none yet.
 */
export async function runWatched<T>(
  pipe: string | (() => string | undefined),
  action: () => Promise<T>,
  patience = 3000,
): Promise<{ result: T; waited: boolean }> {
  let waited = false;
  let trying: NodeJS.Timeout | undefined;
  let attempt: Promise<void> | undefined;
  const free = async () => {
    try {
      const target = typeof pipe === 'function' ? pipe() : pipe;
      if (target === undefined) return;
      const writer = await open(target, constants.O_WRONLY | constants.O_NONBLOCK);
      try {
        // Only a named pipe that something reads lets a writer in; a plain file always does.
        if ((await writer.stat()).isFIFO()) waited = true;
      } finally {
        await writer.close();
      }
    } catch {
      // Nobody is waiting to read the pipe, so there is nothing to free.
    }
  };
  const timer = setTimeout(() => {
    trying = setInterval(() => {
      attempt ??= free().finally(() => {
        attempt = undefined;
      });
    }, 50);
  }, patience);
  const stop = async () => {
    clearTimeout(timer);
    clearInterval(trying);
    await attempt;
  };
  try {
    const result = await action();
    await stop();
    return { result, waited };
  } finally {
    await stop();
  }
}
