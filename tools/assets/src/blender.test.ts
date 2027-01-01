import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { type WriteStream, createWriteStream } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Readable, Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runBlender } from './blender';
import type { BuildEnvironment } from './scratch';

// One case gives the log a sink that is slow to take what it is given.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, createWriteStream: vi.fn(actual.createWriteStream) };
});

// Two cases wait for events of the process itself, so they need the process the run started.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

/** The process of the latest run; a run starts it before its first await. */
const lastChild = () => vi.mocked(spawn).mock.results.at(-1)?.value as ChildProcess;

// Blender is not installed in CI: these scripts stand in for it and do what one case needs.
let dir = '';
let count = 0;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'sw-blender-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function fakeBlender(body: string): Promise<BuildEnvironment> {
  const blenderBin = path.join(dir, `blender-${++count}`);
  await writeFile(blenderBin, `#!/bin/sh\n${body}\n`);
  await chmod(blenderBin, 0o755);
  return { blenderBin, scratchDir: dir, minFreeBytes: 0 };
}

const logOf = () => path.join(dir, `run-${count}.log`);

describe('runBlender', () => {
  it('runs headless with factory settings and a failing exit code for Python errors, then the script and its own arguments after "--"', async () => {
    const environment = await fakeBlender(`printf '%s\\n' "$@" > "$0.args"`);

    await runBlender(environment, {
      script: '/repo/assets/build.py',
      args: ['--out', 'a folder', '$HOME; echo no'],
      logPath: logOf(),
    });

    const args = (await readFile(`${environment.blenderBin}.args`, 'utf8'))
      .split('\n')
      .slice(0, -1);
    expect(args).toEqual([
      '-b',
      '--factory-startup',
      '--python-exit-code',
      '1',
      '-P',
      '/repo/assets/build.py',
      '--',
      '--out',
      'a folder',
      '$HOME; echo no',
    ]);
  });

  it.each([
    ['standard output', 'stdout', 'echo "to stdout"; exec 1>&-', 'echo "to stderr" >&2'],
    ['standard error', 'stderr', 'echo "to stderr" >&2; exec 2>&-', 'echo "to stdout"'],
  ] as const)(
    'keeps what the process prints on both streams when %s closes first',
    async (_case, first, closeIt, thenPrint) => {
      // The process waits for a gate file, so what it prints on the other stream comes after the
      // run has seen the first one close, whatever the speed of the machine.
      const environment = await fakeBlender(
        `${closeIt}\ni=0\nwhile [ ! -e "$0.gate" ] && [ $i -lt 400 ]; do sleep 0.025; i=$((i+1)); done\n${thenPrint}`,
      );

      const running = runBlender(environment, { script: 'build.py', args: [], logPath: logOf() });
      await once(lastChild()[first] as Readable, 'end');
      await writeFile(`${environment.blenderBin}.gate`, '');
      await running;

      const log = await readFile(logOf(), 'utf8');
      expect(log).toContain('to stdout');
      expect(log).toContain('to stderr');
    },
  );

  it('has written all of the output when it returns, however slowly the log takes it', async () => {
    const written: string[] = [];
    let release = () => {};
    const slow = new Writable({
      write(chunk: Buffer, _encoding, done) {
        release = () => {
          written.push(chunk.toString());
          done();
        };
      },
    });
    vi.mocked(createWriteStream).mockReturnValueOnce(slow as unknown as WriteStream);
    const environment = await fakeBlender('echo "first line"');
    let returned = false;

    const running = runBlender(environment, {
      script: 'build.py',
      args: [],
      logPath: logOf(),
    }).finally(() => {
      returned = true;
    });
    // The process is gone and its streams are closed, and the log still holds the line.
    await once(lastChild(), 'close');
    await new Promise((resolve) => setImmediate(resolve));
    expect(returned).toBe(false);
    expect(written).toEqual([]);

    release();
    await running;
    expect(written.join('')).toBe('first line\n');
  });

  it('fails, naming the signal and the log, when the process is stopped by a signal and has no exit code', async () => {
    const environment = await fakeBlender('kill -9 $$');

    await expect(
      runBlender(environment, { script: 'build.py', args: [], logPath: logOf() }),
    ).rejects.toThrow(`Blender was stopped by SIGKILL; see ${logOf()}`);
  });

  it('fails with the error of the system when the program cannot be started', async () => {
    const environment = {
      blenderBin: path.join(dir, 'no-such-blender'),
      scratchDir: dir,
      minFreeBytes: 0,
    };

    await expect(
      runBlender(environment, {
        script: 'build.py',
        args: [],
        logPath: path.join(dir, 'none.log'),
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not leave the process waiting for input', async () => {
    const environment = await fakeBlender('cat > /dev/null');

    await runBlender(environment, { script: 'build.py', args: [], logPath: logOf() });
  });
});
