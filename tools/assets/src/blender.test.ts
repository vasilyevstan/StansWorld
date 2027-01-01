import { type WriteStream, createWriteStream } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runBlender } from './blender';
import type { BuildEnvironment } from './scratch';

// One case gives the log a sink that is slow to take what it is given.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, createWriteStream: vi.fn(actual.createWriteStream) };
});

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
    [
      'standard output closes first',
      `echo "to stdout"; exec 1>&-; sleep 0.3; echo "to stderr" >&2`,
    ],
    ['standard error closes first', `echo "to stderr" >&2; exec 2>&-; sleep 0.3; echo "to stdout"`],
  ])('keeps what the process prints on both streams when %s', async (_case, body) => {
    const environment = await fakeBlender(body);

    await runBlender(environment, { script: 'build.py', args: [], logPath: logOf() });

    const log = await readFile(logOf(), 'utf8');
    expect(log).toContain('to stdout');
    expect(log).toContain('to stderr');
  });

  it('has written all of the output when it returns, however slowly the log takes it', async () => {
    const written: string[] = [];
    const slow = new Writable({
      write(chunk: Buffer, _encoding, done) {
        setTimeout(() => {
          written.push(chunk.toString());
          done();
        }, 50);
      },
    });
    vi.mocked(createWriteStream).mockReturnValueOnce(slow as unknown as WriteStream);
    const environment = await fakeBlender('echo "first line"');

    await runBlender(environment, { script: 'build.py', args: [], logPath: logOf() });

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
