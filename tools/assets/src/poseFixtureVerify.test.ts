import { describe, expect, it } from 'vitest';
import { type PoseFixture, readPoseFixture } from './poseFixture';
import { comparePoseFixtures } from './poseFixtureVerify';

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
