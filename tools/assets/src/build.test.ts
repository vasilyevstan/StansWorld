import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTarget, rigBaseline, verifyTarget } from './build';
import { checkRuntimeAssets } from './check';
import { parseRigContract } from './gates/rigContract';
import { checkPipelineFidelity } from './gates/poseFidelity';
import { encodeKtx2 } from './ktx';
import { createIO } from './loader';
import type { RgbaImage } from './maps';
import { type MapSlot, MaterialsError } from './materials';
import { snapshot } from './packTesting';
import { verifyPoseFixture } from './poseFixtureVerify';
import { verifyPoseOracle } from './poseOracleVerify';
import { verifyBand } from './bandVerify';
import { testContract } from './rigTesting';
import { type BuildEnvironment, PreflightError } from './scratch';
import { MAPS, exportedDocument, png, stage } from './stageTesting';
import { TARGETS, type Target, checksForTarget } from './targets';
import { undetectedMutations } from './verify';

vi.setConfig({ testTimeout: 30_000 });

// One sandbox for the whole file: the repository root and the runtime folder that the build code
// sees live in it, so a promotion can never touch the real `apps/web/public/assets`.
const sandbox = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'sw-build-'));
  return {
    root,
    repo: join(root, 'repo'),
    runtime: join(root, 'repo/apps/web/public/assets'),
    scratch: join(root, 'scratch'),
    blender: join(root, 'blender'),
    template: join(root, 'template'),
    secondTemplate: join(root, 'template-second'),
    counter: join(root, 'counter'),
  };
});

vi.mock('./paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./paths')>()),
  repoRoot: sandbox.repo,
  runtimeAssetsDir: sandbox.runtime,
}));

// `ktx` is not available in CI: a structurally valid KTX2 stands in for its output, with a
// truncated mip chain when FAKE_KTX_LEVELS says so.
vi.mock('./ktx', async () => {
  const { SLOT_KTX, syntheticKtx2 } = await import('./packTesting');
  const { imageSha256 } = await import('./maps');
  return {
    encodeKtx2: vi.fn(async (image: RgbaImage, slot: MapSlot, _scratch: string) =>
      syntheticKtx2({
        ...SLOT_KTX[slot],
        width: image.width,
        height: image.height,
        salt: Number.parseInt(imageSha256(image).slice(0, 2), 16),
        ...(process.env.FAKE_KTX_LEVELS ? { levels: Number(process.env.FAKE_KTX_LEVELS) } : {}),
      }),
    ),
  };
});

// The real self-test, wrapped so that a test can make it report something.
vi.mock('./verify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./verify')>();
  return { ...actual, undetectedMutations: vi.fn(actual.undetectedMutations) };
});

// The fixture re-derivation runs Blender on its own script; only the wiring is tested here.
vi.mock('./poseFixtureVerify', () => ({ verifyPoseFixture: vi.fn(async () => []) }));
// The same for the E2 oracle: Blender runs its own script on the pack the verify build just made.
vi.mock('./poseOracleVerify', () => ({ verifyPoseOracle: vi.fn(async () => []) }));
// And the band gates: they read the pack the verify build just made; only the wiring is tested here.
vi.mock('./bandVerify', () => ({ verifyBand: vi.fn(async () => []) }));

// Gate 5 is the real function, wrapped so that a test can see its arguments and make it report.
vi.mock('./gates/poseFidelity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./gates/poseFidelity')>();
  return { ...actual, checkPipelineFidelity: vi.fn(actual.checkPipelineFidelity) };
});

// Blender is not available in CI either: this script copies a prepared stage into `--out`, or
// fails like Blender does, and can hand a different stage to every run after the first.
const FAKE_BLENDER = `#!/bin/sh
echo "$@" > "$FAKE_BLENDER_COUNTER.args"
if [ -n "$FAKE_BLENDER_EXIT" ]; then
  echo "fake blender: failing on purpose" >&2
  exit "$FAKE_BLENDER_EXIT"
fi
while [ "$1" != "--out" ]; do shift; done
runs=$(cat "$FAKE_BLENDER_COUNTER" 2>/dev/null || echo 0)
echo $((runs + 1)) > "$FAKE_BLENDER_COUNTER"
source="$FAKE_BLENDER_STAGE"
if [ "$runs" -ge 1 ] && [ -n "$FAKE_BLENDER_STAGE_AFTER_FIRST" ]; then
  source="$FAKE_BLENDER_STAGE_AFTER_FIRST"
fi
cp -R "$source"/. "$2"/
`;

const BANDS = ['lod0', 'lod1', 'lod2'] as const;

const target: Target = {
  name: 'buildtest',
  script: 'assets/blender/buildtest.py',
  stem: 'fixture',
  pack: 'characters/fixture',
  promote: true,
  rig: 'assets/blender/buildtest.rig.json',
  rigLods: testContract.lods,
  checks: {
    parts: { required: ['body'], bands: BANDS },
    composition: ['body'],
    bands: BANDS,
    density: [{ material: /^mat_/, min: { lod0: 50, lod1: 50, lod2: 50 } }],
  },
};

const environment = (): BuildEnvironment => ({
  blenderBin: sandbox.blender,
  scratchDir: sandbox.scratch,
  minFreeBytes: 0,
});

beforeAll(async () => {
  TARGETS[target.name] = target;
  await mkdir(path.join(sandbox.repo, 'assets/blender'), { recursive: true });
  // Not prettier's default indentation, so a rig written with the defaults is told apart.
  await writeFile(path.join(sandbox.repo, '.prettierrc.json'), '{ "tabWidth": 4 }');
  await writeFile(sandbox.blender, FAKE_BLENDER);
  await chmod(sandbox.blender, 0o755);
});

afterAll(async () => {
  delete TARGETS[target.name];
  await rm(sandbox.root, { recursive: true, force: true });
});

beforeEach(async () => {
  await mkdir(sandbox.scratch, { recursive: true });
  await writeFile(path.join(sandbox.repo, target.rig), JSON.stringify(testContract));
  await rm(sandbox.runtime, { recursive: true, force: true });
  await rm(sandbox.counter, { force: true });
  await rm(`${sandbox.counter}.args`, { force: true });
  await rm(sandbox.template, { recursive: true, force: true });
  await rm(sandbox.secondTemplate, { recursive: true, force: true });
  await stage(sandbox.template);
  process.env.FAKE_BLENDER_STAGE = sandbox.template;
  process.env.FAKE_BLENDER_COUNTER = sandbox.counter;
  delete process.env.FAKE_BLENDER_EXIT;
  delete process.env.FAKE_BLENDER_STAGE_AFTER_FIRST;
  delete process.env.FAKE_KTX_LEVELS;
  vi.mocked(encodeKtx2).mockClear();
  vi.mocked(undetectedMutations).mockClear();
  vi.mocked(verifyPoseFixture).mockClear();
  vi.mocked(verifyPoseOracle).mockClear();
  vi.mocked(verifyBand).mockClear();
  vi.mocked(checkPipelineFidelity).mockClear();
});

afterEach(async () => {
  await rm(sandbox.scratch, { recursive: true, force: true });
});

const options = { promote: true, keep: false };

/** Replace one file of the prepared stage by a link to a good copy of it outside every run folder. */
async function linkTemplateFile(name: string): Promise<void> {
  const outside = path.join(sandbox.root, 'outside');
  await mkdir(outside, { recursive: true });
  await copyFile(path.join(sandbox.template, name), path.join(outside, name));
  await rm(path.join(sandbox.template, name));
  await symlink(path.join(outside, name), path.join(sandbox.template, name));
}

describe('buildTarget', () => {
  it('compares the optimised clips with the exported intermediate after the optimiser (gate 5)', async () => {
    vi.mocked(checkPipelineFidelity).mockReturnValueOnce(['gate 5: a clip moved in the pipeline']);
    const result = await buildTarget(
      { ...target, checksClipFidelity: true },
      environment(),
      options,
    );

    expect(result.findings).toEqual(['gate 5: a clip moved in the pipeline']);
    expect(result.promoted).toBe(false);
    expect(checkPipelineFidelity).toHaveBeenCalledTimes(1);
    const [intermediate, optimised] = vi.mocked(checkPipelineFidelity).mock.calls[0];
    // The exported GLB is uncompressed; the optimised pack carries the meshopt extension.
    expect(
      intermediate
        .getRoot()
        .listExtensionsUsed()
        .map((e) => e.extensionName),
    ).not.toContain('EXT_meshopt_compression');
    expect(
      optimised
        .getRoot()
        .listExtensionsUsed()
        .map((e) => e.extensionName),
    ).toContain('KHR_texture_basisu');
  });

  it('does not run gate 5 for a target that declares no clips to keep', async () => {
    const result = await buildTarget(target, environment(), options);

    expect(result.findings).toEqual([]);
    expect(checkPipelineFidelity).not.toHaveBeenCalled();
  });

  it('promotes a build that passed every gate, and clears its run folder', async () => {
    const result = await buildTarget(target, environment(), options);

    expect(result.findings).toEqual([]);
    expect(result.promoted).toBe(true);
    expect(existsSync(result.runDir)).toBe(false);
    const files = Object.keys(result.manifest!.files);
    expect(files).toContain('characters/fixture.gltf');
    expect(Object.keys(await snapshot(sandbox.runtime)).sort()).toEqual(
      [...files, 'manifest.json'].sort(),
    );
    expect(await checkRuntimeAssets(sandbox.runtime, checksForTarget)).toEqual({ findings: [] });
  });

  it('builds and checks without promoting when asked, and keeps the run folder when asked', async () => {
    const result = await buildTarget(target, environment(), { promote: false, keep: true });

    expect(result.findings).toEqual([]);
    expect(result.promoted).toBe(false);
    expect(result.manifest).not.toBeNull();
    expect(existsSync(sandbox.runtime)).toBe(false);
    expect((await readdir(result.runDir)).sort()).toEqual(['blender.log', 'out', 'stage', 'tree']);
  });

  it('never promotes a target that is marked as built-only, even when promotion is asked for', async () => {
    const result = await buildTarget({ ...target, promote: false }, environment(), options);

    expect(result.findings).toEqual([]);
    expect(result.promoted).toBe(false);
    expect(existsSync(sandbox.runtime)).toBe(false);
  });

  it('leaves the previous pack in use when the next build fails a gate, and keeps its run folder', async () => {
    await buildTarget(target, environment(), options);
    const before = await snapshot(sandbox.runtime);

    await rm(sandbox.template, { recursive: true });
    await stage(sandbox.template, {
      maps: { ...MAPS, 'maps/body_basecolor.png': png(() => [100, 100, 100]) },
    });
    const result = await buildTarget(target, environment(), options);

    expect(result.findings).toContain(
      'material "mat_body": baseColor map is blank (standard deviation 0, at least 2 required)',
    );
    expect(result.promoted).toBe(false);
    expect(result.manifest).toBeNull();
    expect(await snapshot(sandbox.runtime)).toEqual(before);
    // It stopped at the optimiser: its output folder was never written.
    expect((await readdir(result.runDir)).sort()).toEqual(['blender.log', 'stage']);
  });

  it('leaves the runtime folder alone when the folder a promotion would leave behind fails its checks', async () => {
    await buildTarget(target, environment(), options);
    await writeFile(path.join(sandbox.runtime, 'stray.txt'), 'not in the manifest');
    const before = await snapshot(sandbox.runtime);
    // A different build of the target, so that promoting it would change the folder.
    await stage(sandbox.secondTemplate, {
      maps: {
        ...MAPS,
        'maps/body_basecolor.png': png((x, y) => [(x + y) % 2 ? 200 : 41, 90, 60]),
      },
    });
    process.env.FAKE_BLENDER_STAGE = sandbox.secondTemplate;

    const result = await buildTarget(target, environment(), options);

    expect(result.findings).toEqual(['stray.txt is on disk but not in the manifest (stray file)']);
    expect(result.promoted).toBe(false);
    expect(await snapshot(sandbox.runtime)).toEqual(before);
    // The tree was assembled and judged, so it is there to look at.
    expect((await readdir(result.runDir)).sort()).toEqual(['blender.log', 'out', 'stage', 'tree']);
  });

  it('stops when Blender fails, names its log, and promotes nothing', async () => {
    process.env.FAKE_BLENDER_EXIT = '3';

    const error = await buildTarget(target, environment(), options).catch((e: unknown) => e);

    const message = (error as Error).message;
    expect(message).toMatch(/^Blender exited with code 3; see .*blender\.log$/);
    const log = message.replace(/^.*; see /, '');
    expect(await readFile(log, 'utf8')).toContain('fake blender: failing on purpose');
    expect(existsSync(sandbox.runtime)).toBe(false);
  });

  it.each([
    ['the scratch folder is missing', { scratchDir: path.join(sandbox.root, 'not-mounted') }],
    ['Blender is not installed', { blenderBin: path.join(sandbox.root, 'no-blender') }],
  ])('stops before Blender runs when %s', async (_problem, broken) => {
    await expect(buildTarget(target, { ...environment(), ...broken }, options)).rejects.toThrow(
      PreflightError,
    );
    expect(existsSync(`${sandbox.counter}.args`)).toBe(false);
  });

  it('runs the script of its target in a run folder named after it, and records the target in the manifest', async () => {
    const result = await buildTarget(target, environment(), { promote: false, keep: true });

    expect(path.dirname(result.runDir)).toBe(sandbox.scratch);
    expect(path.basename(result.runDir)).toMatch(/^build-buildtest-/);
    const args = (await readFile(`${sandbox.counter}.args`, 'utf8')).trim().split(' ');
    expect(args[args.indexOf('-P') + 1]).toBe(path.join(sandbox.repo, target.script));
    expect(args.slice(args.indexOf('--'))).toEqual([
      '--',
      '--out',
      path.join(result.runDir, 'stage'),
    ]);
    expect(result.manifest!.packs['characters/fixture.gltf'].target).toBe('buildtest');
  });

  it('lets the texture encoder work in the run folder, on the scratch drive', async () => {
    const result = await buildTarget(target, environment(), options);

    const folders = vi.mocked(encodeKtx2).mock.calls.map((call) => call[2]);
    expect(folders).toHaveLength(4);
    expect(new Set(folders)).toEqual(new Set([result.runDir]));
  });

  it('builds to the checks of its target', async () => {
    const demanding: Target = {
      ...target,
      checks: {
        ...target.checks,
        density: [{ material: /^mat_/, min: { lod0: 1e9, lod1: 1e9, lod2: 1e9 } }],
      },
    };

    const result = await buildTarget(demanding, environment(), options);

    expect(result.findings).toHaveLength(3);
    for (const finding of result.findings) {
      expect(finding).toMatch(/ px\/m is below the 1000000000 px\/m minimum for lod[012]$/);
    }
    expect(result.promoted).toBe(false);
    expect(existsSync(sandbox.runtime)).toBe(false);
  });

  it('quantises texture coordinates to the precision of its target', async () => {
    // A tiny u on the second vertex of every quad, whose decoded value shows the bits used.
    const doc = exportedDocument();
    for (const mesh of doc.getRoot().listMeshes()) {
      for (const primitive of mesh.listPrimitives()) {
        primitive
          .getAttribute('TEXCOORD_0')
          ?.setArray(new Float32Array([0, 0, 0.00137, 0, 0.00137, 0.00137, 0, 0.00137]));
      }
    }
    await rm(sandbox.template, { recursive: true });
    await stage(sandbox.template, { doc });
    const coarse: Target = {
      ...target,
      name: 'buildtest-coarse',
      quantiseTexcoord: 10,
      checks: { ...target.checks, density: [] },
    };
    TARGETS[coarse.name] = coarse;

    try {
      const result = await buildTarget(coarse, environment(), { promote: false, keep: true });

      expect(result.findings).toEqual([]);
      const written = await (
        await createIO()
      ).read(path.join(result.tree, 'characters/fixture.gltf'));
      const uv = written.getRoot().listMeshes()[0].listPrimitives()[0].getAttribute('TEXCOORD_0');
      const error = Math.abs((uv?.getElement(1, [0, 0])[0] ?? Number.NaN) - 0.00137);
      expect(error).toBeGreaterThan(3e-4);
      expect(error).toBeLessThan(5e-4);
    } finally {
      delete TARGETS[coarse.name];
    }
  });

  it('stops on a texture that the runtime checks refuse although the optimiser accepted the build', async () => {
    process.env.FAKE_KTX_LEVELS = '1';

    const result = await buildTarget(target, environment(), options);

    expect(result.findings).toHaveLength(4);
    for (const finding of result.findings) {
      expect(finding).toMatch(
        /^characters\/fixture\.gltf: tex\/[0-9a-f]{16}\.ktx2 has 1 mip levels \(header says 1\), expected the complete chain of 5$/,
      );
    }
    expect(result.promoted).toBe(false);
    expect(existsSync(sandbox.runtime)).toBe(false);
    // It got as far as the optimiser's output and no further, which is what a reader of the folder sees.
    expect((await readdir(result.runDir)).sort()).toEqual(['blender.log', 'out', 'stage']);
  });

  it('builds from its own sources alone when it does not promote, whatever the runtime folder holds', async () => {
    await buildTarget(target, environment(), options);
    await writeFile(path.join(sandbox.runtime, 'stray.txt'), 'not in the manifest');

    const result = await buildTarget(target, environment(), { promote: false, keep: true });

    expect(result.findings).toEqual([]);
    expect(existsSync(path.join(result.tree, 'stray.txt'))).toBe(false);
  });

  it.each(['fixture.glb', 'fixture.materials.json'])(
    'stops when Blender leaves %s as a link, even to a good copy, and leaves the runtime folder as it was',
    async (name) => {
      await buildTarget(target, environment(), options);
      const before = await snapshot(sandbox.runtime);
      await linkTemplateFile(name);

      await expect(buildTarget(target, environment(), options)).rejects.toThrow(
        new MaterialsError(`path "${name}" is a link; it must be a regular file`),
      );

      expect(await snapshot(sandbox.runtime)).toEqual(before);
    },
  );

  it('builds and promotes when the scratch folder is reached through a link (false-positive control)', async () => {
    const via = path.join(sandbox.root, 'scratch-via');
    await rm(via, { force: true });
    await symlink(sandbox.scratch, via);

    const result = await buildTarget(target, { ...environment(), scratchDir: via }, options);

    expect(result.findings).toEqual([]);
    expect(result.promoted).toBe(true);
    await rm(via, { force: true });
  });
});

describe('verifyTarget', () => {
  it('passes two identical builds whose damaged copies the checker rejects, and leaves nothing behind', async () => {
    expect(await verifyTarget(target, environment())).toEqual([]);

    expect(await readdir(sandbox.scratch)).toEqual([]);
    expect(existsSync(sandbox.runtime)).toBe(false);
  });

  it('re-derives the pose fixture for a target that asks for it, and reports what it finds', async () => {
    expect(await verifyTarget(target, environment())).toEqual([]);
    expect(verifyPoseFixture).not.toHaveBeenCalled();

    vi.mocked(verifyPoseFixture).mockResolvedValueOnce(['the pose fixture is stale']);
    const findings = await verifyTarget({ ...target, verifiesPoseFixture: true }, environment());

    expect(verifyPoseFixture).toHaveBeenCalledTimes(1);
    expect(findings).toEqual(['the pose fixture is stale']);
  });

  it('runs the E2 oracle on the first build for a target that asks for it, and fails on a finding', async () => {
    expect(await verifyTarget(target, environment())).toEqual([]);
    expect(verifyPoseOracle).not.toHaveBeenCalled();

    vi.mocked(verifyPoseOracle).mockResolvedValueOnce(['E2a: the evaluator differs from Blender']);
    const findings = await verifyTarget({ ...target, verifiesPoseOracle: true }, environment());

    expect(verifyPoseOracle).toHaveBeenCalledTimes(1);
    const [, packFile] = vi.mocked(verifyPoseOracle).mock.calls[0];
    expect(packFile).toMatch(/tree[\\/]characters[\\/]fixture\.gltf$/);
    expect(findings).toEqual(['E2a: the evaluator differs from Blender']);
  });

  it('runs the band gates on the first build for a target that asks for it, and fails on a finding', async () => {
    expect(await verifyTarget(target, environment())).toEqual([]);
    expect(verifyBand).not.toHaveBeenCalled();

    vi.mocked(verifyBand).mockResolvedValueOnce(['G6: the band floats']);
    const findings = await verifyTarget({ ...target, verifiesBand: true }, environment());

    expect(verifyBand).toHaveBeenCalledTimes(1);
    expect(vi.mocked(verifyBand).mock.calls[0][0]).toMatch(
      /tree[\\/]characters[\\/]fixture\.gltf$/,
    );
    expect(findings).toEqual(['G6: the band floats']);
  });

  it('reports two builds of the same sources that differ, and keeps both run folders', async () => {
    await stage(sandbox.secondTemplate, {
      maps: {
        ...MAPS,
        'maps/body_basecolor.png': png((x, y) => [(x + y) % 2 ? 200 : 41, 90, 60]),
      },
    });
    process.env.FAKE_BLENDER_STAGE_AFTER_FIRST = sandbox.secondTemplate;

    const findings = await verifyTarget(target, environment());

    expect(findings).toContain(
      'characters/fixture.gltf differs between two builds of the same sources',
    );
    expect(await readdir(sandbox.scratch)).toHaveLength(2);
  });

  it('reports the findings of a build that fails a gate instead of comparing it, and keeps both run folders', async () => {
    await stage(sandbox.secondTemplate, {
      maps: { ...MAPS, 'maps/body_basecolor.png': png(() => [100, 100, 100]) },
    });
    process.env.FAKE_BLENDER_STAGE_AFTER_FIRST = sandbox.secondTemplate;

    const findings = await verifyTarget(target, environment());

    expect(findings).toEqual([
      'material "mat_body": baseColor map is blank (standard deviation 0, at least 2 required)',
    ]);
    expect(await readdir(sandbox.scratch)).toHaveLength(2);
  });

  it('reports a damaged copy that the checker accepts, and keeps both run folders', async () => {
    vi.mocked(undetectedMutations).mockResolvedValueOnce([
      'flipping a byte of the buffer was not detected',
    ]);

    const findings = await verifyTarget(target, environment());

    expect(findings).toEqual(['flipping a byte of the buffer was not detected']);
    expect(await readdir(sandbox.scratch)).toHaveLength(2);
    // It damages a copy of the first build's tree, judged by the same checker as a real build.
    const [tree, folder, check] = vi.mocked(undetectedMutations).mock.calls[0];
    expect(path.basename(tree)).toBe('tree');
    expect(path.dirname(tree)).toBe(folder);
    expect(await check(tree)).toEqual([]);
    await writeFile(path.join(tree, 'stray.txt'), 'not in the manifest');
    expect(await check(tree)).toEqual([
      'stray.txt is on disk but not in the manifest (stray file)',
    ]);
  });
});

describe('rigBaseline', () => {
  it('writes the frozen rig of a fresh export, formatted like the repository, and clears its run folder', async () => {
    const file = path.join(sandbox.repo, target.rig);
    await rm(file);

    expect(await rigBaseline(target, environment())).toBe(target.rig);

    const text = await readFile(file, 'utf8');
    expect(parseRigContract(JSON.parse(text))).toEqual(testContract);
    expect(text).toContain('\n    "joints": [');
    expect(await readdir(path.dirname(file))).toEqual([path.basename(file)]);
    expect(await readdir(sandbox.scratch)).toEqual([]);
  });

  it('leaves the committed rig alone and clears its run folder when the export is unusable', async () => {
    const file = path.join(sandbox.repo, target.rig);
    const before = await readFile(file, 'utf8');
    await rm(path.join(sandbox.template, 'fixture.glb'));

    await expect(rigBaseline(target, environment())).rejects.toThrow();

    expect(await readFile(file, 'utf8')).toBe(before);
    expect(await readdir(sandbox.scratch)).toEqual([]);
  });

  it('leaves the committed rig alone when the export is a link, even to a good copy', async () => {
    const file = path.join(sandbox.repo, target.rig);
    const before = await readFile(file, 'utf8');
    await linkTemplateFile('fixture.glb');

    await expect(rigBaseline(target, environment())).rejects.toThrow(
      new MaterialsError('path "fixture.glb" is a link; it must be a regular file'),
    );

    expect(await readFile(file, 'utf8')).toBe(before);
    expect(await readdir(sandbox.scratch)).toEqual([]);
  });

  it('leaves the committed rig alone when the export has no inverse bind matrices', async () => {
    const file = path.join(sandbox.repo, target.rig);
    const before = await readFile(file, 'utf8');
    const doc = exportedDocument();
    for (const skin of doc.getRoot().listSkins()) skin.setInverseBindMatrices(null);
    await rm(sandbox.template, { recursive: true });
    await stage(sandbox.template, { doc });

    const failure = await rigBaseline(target, environment()).then(
      () => undefined,
      (error: unknown) => error as Error,
    );

    expect(failure?.message).toBe(
      'the exported rig is not a valid contract (joint "j00_root": ibm must be 16 numbers); ' +
        `${target.rig} was not changed`,
    );
    // The reader of the message can still get at what the contract parser said.
    expect(failure?.cause).toBeInstanceOf(Error);
    expect((failure?.cause as Error).message).toBe('joint "j00_root": ibm must be 16 numbers');
    expect(await readFile(file, 'utf8')).toBe(before);
    expect(await readdir(path.dirname(file))).toEqual([path.basename(file)]);
    expect(await readdir(sandbox.scratch)).toEqual([]);
  });

  it('leaves the committed rig alone when a LOD band keeps a joint the export does not have', async () => {
    const file = path.join(sandbox.repo, target.rig);
    const before = await readFile(file, 'utf8');
    const broken = { ...target, rigLods: { lod1: ['j00_root', 'j99_missing'] } };

    await expect(rigBaseline(broken, environment())).rejects.toThrow(
      'the exported rig is not a valid contract (lod1: lists a joint that the rig does not have); ' +
        `${target.rig} was not changed`,
    );

    expect(await readFile(file, 'utf8')).toBe(before);
    expect(await readdir(sandbox.scratch)).toEqual([]);
  });
});
