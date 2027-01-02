import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { POSE_FIXTURE, type PoseFixture, readPoseFixture } from './poseFixture';
import { comparePoseFixtures, verifyPoseFixture } from './poseFixtureVerify';
import type { BuildEnvironment } from './scratch';

// A stand-in for Blender that hands `--out` a prepared file, or fails like Blender does.
const FAKE_BLENDER = `#!/bin/sh
if [ -n "$FAKE_EXIT" ]; then echo "fake blender: failing on purpose" >&2; exit "$FAKE_EXIT"; fi
while [ "$1" != "--out" ]; do shift; done
cp "$FAKE_FIXTURE" "$2"
`;

describe('running the re-derivation', () => {
  let root = '';
  let environment: BuildEnvironment;
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'sw-pose-verify-'));
    await writeFile(path.join(root, 'blender'), FAKE_BLENDER);
    await chmod(path.join(root, 'blender'), 0o755);
    await writeFile(
      path.join(root, 'stale.json'),
      JSON.stringify({ ...readPoseFixture(), glb: 'AAAA' }),
    );
    environment = { blenderBin: path.join(root, 'blender'), scratchDir: root, minFreeBytes: 0 };
  });
  afterAll(() => rm(root, { recursive: true, force: true }));
  const folders = async () =>
    (await readdir(root)).filter((name) => name.startsWith('pose-fixture-'));
  const clear = async () => {
    for (const name of await folders()) await rm(path.join(root, name), { recursive: true });
    delete process.env.FAKE_EXIT;
  };

  it('leaves nothing behind when the fixture is current', async () => {
    await clear();
    process.env.FAKE_FIXTURE = POSE_FIXTURE;
    expect(await verifyPoseFixture(environment)).toEqual([]);
    expect(await folders()).toEqual([]);
  });

  // P74: a failed run keeps its evidence.
  it('keeps the run folder when the derivation differs', async () => {
    await clear();
    process.env.FAKE_FIXTURE = path.join(root, 'stale.json');
    expect(await verifyPoseFixture(environment)).toHaveLength(1);
    const [kept] = await folders();
    expect(await readdir(path.join(root, kept))).toEqual(
      expect.arrayContaining(['blender.log', 'pose_fixture.json']),
    );
  });

  it('keeps the run folder and its log when Blender fails', async () => {
    await clear();
    process.env.FAKE_EXIT = '3';
    await expect(verifyPoseFixture(environment)).rejects.toThrow('Blender exited with code 3');
    const [kept] = await folders();
    expect(await readFile(path.join(root, kept, 'blender.log'), 'utf8')).toContain(
      'failing on purpose',
    );
    await clear();
  });
});

describe('re-deriving the E1 fixture', () => {
  it('accepts the fixture against itself', () => {
    expect(comparePoseFixtures(readPoseFixture(), readPoseFixture())).toEqual([]);
  });

  it('rejects a stale expected vertex, a changed frame list and a changed GLB', () => {
    const stale: PoseFixture = structuredClone(readPoseFixture());
    stale.clips.linear.vertices['6'][3][1] += 0.0002;
    expect(comparePoseFixtures(readPoseFixture(), stale)).toEqual([
      expect.stringContaining('"linear" frame 6 is 0.200 mm'),
    ]);
    const frames: PoseFixture = structuredClone(readPoseFixture());
    frames.clips.step.frames = [0, 3];
    expect(comparePoseFixtures(readPoseFixture(), frames)).toEqual([
      'the pose fixture clip "step" has different frames than Blender derives now',
    ]);
    const glb: PoseFixture = { ...readPoseFixture(), glb: 'AAAA' };
    expect(comparePoseFixtures(readPoseFixture(), glb)).toHaveLength(1);
  });

  it('allows a difference below the tolerance', () => {
    const near: PoseFixture = structuredClone(readPoseFixture());
    near.clips.linear.vertices['6'][3][1] += 0.00002;
    expect(comparePoseFixtures(readPoseFixture(), near)).toEqual([]);
  });
});
