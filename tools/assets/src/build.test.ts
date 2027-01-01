import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTarget, rigBaseline, verifyTarget } from './build';
import { checkRuntimeAssets } from './check';
import { parseRigContract } from './gates/rigContract';
import type { RgbaImage } from './maps';
import type { MapSlot } from './materials';
import { snapshot } from './packTesting';
import { testContract } from './rigTesting';
import { type BuildEnvironment, PreflightError } from './scratch';
import { MAPS, png, stage } from './stageTesting';
import { TARGETS, type Target, checksForTarget } from './targets';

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

// `ktx` is not available in CI: a structurally valid KTX2 stands in for its output.
vi.mock('./ktx', async () => {
  const { SLOT_KTX, syntheticKtx2 } = await import('./packTesting');
  const { imageSha256 } = await import('./maps');
  return {
    encodeKtx2: async (image: RgbaImage, slot: MapSlot) =>
      syntheticKtx2({
        ...SLOT_KTX[slot],
        width: image.width,
        height: image.height,
        salt: Number.parseInt(imageSha256(image).slice(0, 2), 16),
      }),
  };
});

// Blender is not available in CI either: this script copies a prepared stage into `--out`, or
// fails like Blender does, and can hand a different stage to every run after the first.
const FAKE_BLENDER = `#!/bin/sh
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
  await writeFile(path.join(sandbox.repo, target.rig), JSON.stringify(testContract));
  await writeFile(sandbox.blender, FAKE_BLENDER);
  await chmod(sandbox.blender, 0o755);
});

afterAll(async () => {
  delete TARGETS[target.name];
  await rm(sandbox.root, { recursive: true, force: true });
});

beforeEach(async () => {
  await mkdir(sandbox.scratch, { recursive: true });
  await rm(sandbox.runtime, { recursive: true, force: true });
  await rm(sandbox.counter, { force: true });
  await rm(sandbox.template, { recursive: true, force: true });
  await stage(sandbox.template);
  process.env.FAKE_BLENDER_STAGE = sandbox.template;
  process.env.FAKE_BLENDER_COUNTER = sandbox.counter;
  delete process.env.FAKE_BLENDER_EXIT;
  delete process.env.FAKE_BLENDER_STAGE_AFTER_FIRST;
});

afterEach(async () => {
  await rm(sandbox.scratch, { recursive: true, force: true });
});

const options = { promote: true, keep: false };

describe('buildTarget', () => {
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
    expect(existsSync(result.runDir)).toBe(true);
  });

  it('leaves the runtime folder alone when the folder a promotion would leave behind fails its checks', async () => {
    await buildTarget(target, environment(), options);
    await writeFile(path.join(sandbox.runtime, 'stray.txt'), 'not in the manifest');
    const before = await snapshot(sandbox.runtime);

    const result = await buildTarget(target, environment(), options);

    expect(result.findings).toEqual(['stray.txt is on disk but not in the manifest (stray file)']);
    expect(result.promoted).toBe(false);
    expect(await snapshot(sandbox.runtime)).toEqual(before);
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

  it('stops before Blender runs when the scratch folder is missing', async () => {
    const missing = { ...environment(), scratchDir: path.join(sandbox.root, 'not-mounted') };

    await expect(buildTarget(target, missing, options)).rejects.toThrow(PreflightError);
    expect(existsSync(sandbox.counter)).toBe(false);
  });
});

describe('verifyTarget', () => {
  it('passes two identical builds whose damaged copies the checker rejects, and leaves nothing behind', async () => {
    expect(await verifyTarget(target, environment())).toEqual([]);

    expect(await readdir(sandbox.scratch)).toEqual([]);
    expect(existsSync(sandbox.runtime)).toBe(false);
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
});

describe('rigBaseline', () => {
  it('writes the frozen rig of a fresh export, formatted like the repository, and clears its run folder', async () => {
    const file = path.join(sandbox.repo, target.rig);
    await rm(file);

    expect(await rigBaseline(target, environment())).toBe(target.rig);

    const text = await readFile(file, 'utf8');
    expect(parseRigContract(JSON.parse(text))).toEqual(testContract);
    expect(text).toContain('\n  "joints": [');
    expect(await readdir(sandbox.scratch)).toEqual([]);
  });
});
