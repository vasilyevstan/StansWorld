import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTarget, rigBaseline, verifyTarget } from './build';
import { checkRuntimeAssets } from './check';
import { main } from './cli';
import { emptyManifest } from './manifest';
import { runtimeAssetsDir } from './paths';
import { readBuildEnvironment } from './scratch';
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
vi.mock('./scratch', () => ({ readBuildEnvironment: vi.fn(() => ENVIRONMENT) }));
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
    await expect(main(['build'])).rejects.toThrow(
      'a target is required; targets: fixture, runtime, runtime_b, cosmonaut',
    );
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
        'runtime',
        'runtime_b',
        'cosmonaut',
        'second',
      ]);
      expect(errors()).toEqual(['assets:verify fixture failed:\n  - damaged tree accepted']);
      expect(logged()).toEqual([
        'assets:verify runtime ok: two builds identical, damaged trees rejected',
        'assets:verify runtime_b ok: two builds identical, damaged trees rejected',
        'assets:verify cosmonaut ok: two builds identical, damaged trees rejected',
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

describe('the arguments', () => {
  const BUILD = 'build <target> [--no-promote] [--keep]';
  const nothingRan = () => {
    // A command line that is refused is refused before the environment is even read.
    expect(readBuildEnvironment).not.toHaveBeenCalled();
    expect(buildTarget).not.toHaveBeenCalled();
    expect(rigBaseline).not.toHaveBeenCalled();
    expect(verifyTarget).not.toHaveBeenCalled();
    expect(installKtx).not.toHaveBeenCalled();
    expect(checkRuntimeAssets).not.toHaveBeenCalled();
  };

  it.each([
    [['build', 'fixture', '--no-promot'], '--no-promot', 'build', BUILD],
    [['build', 'fixture', '-k'], '-k', 'build', BUILD],
    [['build', 'fixture', '--keep=yes'], '--keep=yes', 'build', BUILD],
    [['build', 'fixture', '--'], '--', 'build', BUILD],
    [['check', '--keep'], '--keep', 'check', 'check'],
    [['verify', '--no-promote'], '--no-promote', 'verify', 'verify [target]'],
    [['setup-ktx', '--keep'], '--keep', 'setup-ktx', 'setup-ktx'],
    [['rig-baseline', 'fixture', '--keep'], '--keep', 'rig-baseline', 'rig-baseline <target>'],
  ])('refuses an option the command does not have: %j', async (argv, option, command, usage) => {
    await expect(main(argv)).rejects.toEqual(
      new Error(`unknown option "${option}" for ${command}\nusage: assets ${usage}`),
    );
    nothingRan();
  });

  it.each([
    [['build', 'fixture', 'extra'], 'extra', 'build', BUILD],
    [['check', 'fixture'], 'fixture', 'check', 'check'],
    [['setup-ktx', 'now'], 'now', 'setup-ktx', 'setup-ktx'],
    [['verify', 'fixture', 'fixture'], 'fixture', 'verify', 'verify [target]'],
    [['rig-baseline', 'fixture', 'second'], 'second', 'rig-baseline', 'rig-baseline <target>'],
  ])('refuses an operand too many: %j', async (argv, operand, command, usage) => {
    await expect(main(argv)).rejects.toEqual(
      new Error(`unexpected argument "${operand}" for ${command}\nusage: assets ${usage}`),
    );
    nothingRan();
  });

  it('takes its options before the target and in any order', async () => {
    vi.mocked(buildTarget).mockResolvedValue(built(false));

    await main(['build', '--keep', '--no-promote', 'fixture']);

    expect(buildTarget).toHaveBeenCalledWith(TARGETS.fixture, ENVIRONMENT, {
      promote: false,
      keep: true,
    });
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'does not mistake the inherited name %s for a command',
    async (name) => {
      await expect(main([name])).rejects.toThrow(/^usage: assets /);
      nothingRan();
    },
  );
});

describe('as a script', () => {
  const run = (...argv: string[]) =>
    promisify(execFile)(process.execPath, [
      '--import',
      'tsx',
      fileURLToPath(new URL('./cli.ts', import.meta.url)),
      ...argv,
    ]).then(
      () => null,
      (error: { code: number; stderr: string }) => error,
    );

  it('prints the usage and fails for a command it does not know', async () => {
    const failure = await run('nonsense');

    expect(failure?.code).toBe(1);
    expect(failure?.stderr).toMatch(/^usage: assets /);
  }, 30_000);

  it('names the option it does not know and fails before it does anything', async () => {
    const failure = await run('build', 'fixture', '--bogus');

    expect(failure?.code).toBe(1);
    expect(failure?.stderr).toBe(
      'unknown option "--bogus" for build\nusage: assets build <target> [--no-promote] [--keep]\n',
    );
  }, 30_000);
});
