import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import type { BuildEnvironment } from './scratch';

export interface BlenderRun {
  script: string;
  args: string[];
  logPath: string;
}

/** Headless, factory settings, and a non-zero exit code on any Python error. */
export async function runBlender(environment: BuildEnvironment, run: BlenderRun): Promise<void> {
  const log = createWriteStream(run.logPath);
  const child = spawn(
    environment.blenderBin,
    ['-b', '--factory-startup', '--python-exit-code', '1', '-P', run.script, '--', ...run.args],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  log.end();
  await finished(log);
  if (code !== 0) throw new Error(`Blender exited with code ${code}; see ${run.logPath}`);
}
