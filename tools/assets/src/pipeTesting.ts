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
 * read, not with a thread of the test process that never comes back. `pipe` may be a function
 * that says where the pipe is once the code under test has made it (a staging folder's name is
 * random); undefined means there is none yet.
 */
export async function runWatched<T>(
  pipe: string | (() => string | undefined),
  action: () => Promise<T>,
  patience = 3000,
): Promise<{ result: T; waited: boolean }> {
  let waited = false;
  let helper: NodeJS.Timeout | undefined;
  const free = async () => {
    const target = typeof pipe === 'function' ? pipe() : pipe;
    if (target === undefined) return;
    try {
      const writer = await open(target, constants.O_WRONLY | constants.O_NONBLOCK);
      await writer.close();
    } catch {
      // Nobody is waiting to read the pipe, so there is nothing to free.
    }
  };
  const timer = setTimeout(() => {
    waited = true;
    helper = setInterval(() => void free(), 50);
  }, patience);
  try {
    const result = await action();
    return { result, waited };
  } finally {
    clearTimeout(timer);
    clearInterval(helper);
  }
}
