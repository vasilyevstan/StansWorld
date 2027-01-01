import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTarget, rigBaseline, verifyTarget } from './build';
import { checkRuntimeAssets } from './check';
import { main } from './cli';
import { emptyManifest } from './manifest';
import { runtimeAssetsDir } from './paths';
import { installKtx } from './setupKtx';
import { TARGETS, checksForTarget } from './targets';

const ENVIRONMENT = vi.hoisted(() => ({
  blenderBin: '/blender',
  scratchDir: '/scratch',
  minFreeBytes: 0,
}));

vi.mock('./build', () => ({ buildTarget: vi.fn(), rigBaseline: vi.fn(), verifyTarget: vi.fn() }));
vi.mock('./check', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./check')>()),
  checkRuntimeAssets: vi.fn(),
}));
vi.mock('./scratch', () => ({ readBuildEnvironment: () => ENVIRONMENT }));
vi.mock('./setupKtx', () => ({ installKtx: vi.fn() }));

const logged = () => vi.mocked(console.log).mock.calls.map((call) => call.join(' '));
const errors = () => vi.mocked(console.error).mock.calls.map((call) => call.join(' '));

const built = (promoted: boolean) => ({
  findings: [],
  runDir: '/scratch/run',
  tree: '/scratch/run/tree',
  manifest: {
    ...emptyManifest(),
    files: { 'a.bin': { bytes: 10, sha256: 'a' }, 'b.ktx2': { bytes: 32, sha256: 'b' } },
  },
  promoted,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('assets build', () => {
  it('promotes by default and reports what it wrote', async () => {
    vi.mocked(buildTarget).mockResolvedValue(built(true));

    await main(['build', 'fixture']);

    expect(buildTarget).toHaveBeenCalledWith(TARGETS.fixture, ENVIRONMENT, {
      promote: true,
      keep: false,
    });
    expect(logged()).toEqual([`built fixture: 2 files, 42 bytes, promoted to ${runtimeAssetsDir}`]);
    expect(process.exitCode).toBeUndefined();
  });

  it('builds without promoting and keeps the run folder when asked', async () => {
    vi.mocked(buildTarget).mockResolvedValue(built(false));

    await main(['build', 'fixture', '--no-promote', '--keep']);

    expect(buildTarget).toHaveBeenCalledWith(TARGETS.fixture, ENVIRONMENT, {
      promote: false,
      keep: true,
    });
    expect(logged()).toEqual([
      'built fixture: 2 files, 42 bytes, not promoted; kept in /scratch/run',
    ]);
  });

  it('lists the findings of a failed build, names the folder it kept, and fails the process', async () => {
    vi.mocked(buildTarget).mockResolvedValue({
      ...built(false),
      findings: ['first problem', 'second problem'],
      manifest: null,
    });

    await main(['build', 'fixture']);

    expect(errors()).toEqual([
      'build of fixture failed (files kept in /scratch/run):\n  - first problem\n  - second problem',
    ]);
    expect(logged()).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('asks for a target it knows', async () => {
    await expect(main(['build'])).rejects.toThrow('a target is required; targets: fixture');
    await expect(main(['build', 'toString'])).rejects.toThrow('unknown target "toString"');
    expect(buildTarget).not.toHaveBeenCalled();
  });
});

describe('assets check', () => {
  it('checks the runtime folder against the checks of the target each pack names', async () => {
    vi.mocked(checkRuntimeAssets).mockResolvedValue({
      findings: [],
      note: 'no runtime assets committed',
    });

    await main(['check']);

    expect(checkRuntimeAssets).toHaveBeenCalledWith(runtimeAssetsDir, checksForTarget);
    expect(logged()).toEqual(['assets:check ok (no runtime assets committed)']);
    expect(process.exitCode).toBeUndefined();
  });

  it('lists what it found and fails the process', async () => {
    vi.mocked(checkRuntimeAssets).mockResolvedValue({ findings: ['one', 'two'] });

    await main(['check']);

    expect(errors()).toEqual(['assets:check failed:\n  - one\n  - two']);
    expect(logged()).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});

describe('assets verify', () => {
  it('verifies every target when none is named, and goes on after one that fails', async () => {
    TARGETS.second = { ...TARGETS.fixture, name: 'second' };
    try {
      vi.mocked(verifyTarget)
        .mockResolvedValueOnce(['damaged tree accepted'])
        .mockResolvedValue([]);

      await main(['verify']);

      expect(vi.mocked(verifyTarget).mock.calls.map(([target]) => target.name)).toEqual([
        'fixture',
        'second',
      ]);
      expect(errors()).toEqual(['assets:verify fixture failed:\n  - damaged tree accepted']);
      expect(logged()).toEqual([
        'assets:verify second ok: two builds identical, damaged trees rejected',
      ]);
      expect(process.exitCode).toBe(1);
    } finally {
      delete TARGETS.second;
    }
  });

  it('verifies only the targets it is given', async () => {
    TARGETS.second = { ...TARGETS.fixture, name: 'second' };
    try {
      vi.mocked(verifyTarget).mockResolvedValue([]);

      await main(['verify', 'second']);

      expect(verifyTarget).toHaveBeenCalledTimes(1);
      expect(verifyTarget).toHaveBeenCalledWith(TARGETS.second, ENVIRONMENT);
      expect(process.exitCode).toBeUndefined();
    } finally {
      delete TARGETS.second;
    }
  });
});

describe('the other commands', () => {
  it('writes the frozen rig of the target it is given', async () => {
    vi.mocked(rigBaseline).mockResolvedValue('assets/blender/fixtures/fixture.rig.json');

    await main(['rig-baseline', 'fixture']);

    expect(rigBaseline).toHaveBeenCalledWith(TARGETS.fixture, ENVIRONMENT);
    expect(logged()).toEqual(['wrote assets/blender/fixtures/fixture.rig.json']);
  });

  it('sets up ktx in the scratch environment', async () => {
    vi.mocked(installKtx).mockResolvedValue('/tools/ktx');

    await main(['setup-ktx']);

    expect(installKtx).toHaveBeenCalledWith(ENVIRONMENT);
    expect(logged()).toEqual(['ktx ready: /tools/ktx']);
  });

  it.each([[[]], [['frobnicate']]])('answers %j with the usage', async (argv) => {
    await expect(main(argv)).rejects.toThrow(/^usage: assets /);
  });
});

describe('as a script', () => {
  it('prints the usage and fails for a command it does not know', async () => {
    const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));

    const failure = await promisify(execFile)(process.execPath, [
      '--import',
      'tsx',
      cli,
      'nonsense',
    ]).then(
      () => null,
      (error: { code: number; stderr: string }) => error,
    );

    expect(failure?.code).toBe(1);
    expect(failure?.stderr).toMatch(/^usage: assets /);
  }, 30_000);
});
