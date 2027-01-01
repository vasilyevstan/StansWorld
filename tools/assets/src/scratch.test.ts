import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type BuildEnvironment,
  DEFAULT_BLENDER_BIN,
  DEFAULT_SCRATCH_DIR,
  MIN_FREE_BYTES,
  PreflightError,
  preflight,
  readBuildEnvironment,
} from './scratch';

describe('readBuildEnvironment', () => {
  it('defaults to the installed Blender and the scratch drive, with 10 GB required', () => {
    expect(readBuildEnvironment({})).toEqual({
      blenderBin: DEFAULT_BLENDER_BIN,
      scratchDir: DEFAULT_SCRATCH_DIR,
      minFreeBytes: MIN_FREE_BYTES,
    });
    expect(MIN_FREE_BYTES).toBe(10 * 1024 ** 3);
  });

  it('takes BLENDER_BIN and STANSWORLD_SCRATCH_DIR from the environment', () => {
    const environment = readBuildEnvironment({
      BLENDER_BIN: '/opt/blender',
      STANSWORLD_SCRATCH_DIR: '/mnt/scratch',
    });
    expect(environment).toMatchObject({ blenderBin: '/opt/blender', scratchDir: '/mnt/scratch' });
  });

  it('treats an empty variable as not set', () => {
    const environment = readBuildEnvironment({ BLENDER_BIN: '', STANSWORLD_SCRATCH_DIR: '' });
    expect(environment).toMatchObject({
      blenderBin: DEFAULT_BLENDER_BIN,
      scratchDir: DEFAULT_SCRATCH_DIR,
    });
  });
});

describe('preflight', () => {
  let dir: string;
  let good: BuildEnvironment;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sw-preflight-'));
    const blenderBin = path.join(dir, 'blender');
    await writeFile(blenderBin, '');
    good = { blenderBin, scratchDir: dir, minFreeBytes: 0 };
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('passes when Blender exists and the scratch folder has room', async () => {
    await expect(preflight(good, { needsBlender: true })).resolves.toBeUndefined();
  });

  it('stops with a message, and does not fall back to another folder, when the scratch folder is missing', async () => {
    const missing = path.join(dir, 'not-mounted');
    const error = await preflight({ ...good, scratchDir: missing }, { needsBlender: false }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PreflightError);
    expect((error as Error).message).toBe(
      'asset build preflight failed:\n' +
        `- scratch folder ${missing} does not exist (mount the drive or set STANSWORLD_SCRATCH_DIR)`,
    );
  });

  it('refuses a scratch path that is a file', async () => {
    const file = path.join(dir, 'a-file');
    await writeFile(file, '');
    await expect(preflight({ ...good, scratchDir: file }, { needsBlender: false })).rejects.toThrow(
      PreflightError,
    );
  });

  it('reports the room it has and the room it needs', async () => {
    const error = await preflight(
      { ...good, minFreeBytes: 2 ** 60 },
      { needsBlender: false },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PreflightError);
    expect((error as Error).message).toMatch(
      new RegExp(
        `^asset build preflight failed:\\n- scratch folder ${dir} has [\\d.]+ GB free, at least 1073741824 GB needed$`,
      ),
    );
  });

  it('reports a missing Blender, but only for a build that needs it', async () => {
    const environment = { ...good, blenderBin: path.join(dir, 'no-blender') };
    await expect(preflight(environment, { needsBlender: false })).resolves.toBeUndefined();
    await expect(preflight(environment, { needsBlender: true })).rejects.toThrow(
      `Blender not found at ${environment.blenderBin} (set BLENDER_BIN)`,
    );
  });

  it('lists every problem at once', async () => {
    const environment = {
      blenderBin: path.join(dir, 'no-blender'),
      scratchDir: path.join(dir, 'not-mounted'),
      minFreeBytes: 0,
    };
    const error = await preflight(environment, { needsBlender: true }).catch(
      (caught: unknown) => caught,
    );
    const lines = (error as Error).message.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('Blender not found');
    expect(lines[2]).toContain('does not exist');
  });
});
