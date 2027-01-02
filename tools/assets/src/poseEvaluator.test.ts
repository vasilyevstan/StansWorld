import { describe, expect, it } from 'vitest';
import { fixturePack, readPoseFixture, worstMm } from './poseFixture';

describe('E1: the pose evaluator against a Blender depsgraph', () => {
  it('reads a rolled bone, LINEAR and STEP clips the way Blender poses them (within 0.5 mm)', async () => {
    const fixture = readPoseFixture();
    expect(Object.keys(fixture.clips)).toEqual(['linear', 'step']);
    expect(Buffer.byteLength(JSON.stringify(fixture))).toBeLessThan(30_000);
    const pack = await fixturePack();
    expect(pack.animations.map((a) => a.name).sort()).toEqual(['linear', 'step']);
    const error = worstMm(pack);
    console.log(`E1 worst vertex error: ${error.toFixed(4)} mm`);
    expect(error).toBeLessThan(0.5);
  });

  describe('liars through the same evaluator all miss by more than 0.5 mm', () => {
    it('a wrong inverse bind matrix', async () => {
      const pack = await fixturePack();
      pack.skins[0].inverseBind[16 * 2 + 13] += 0.02;
      expect(worstMm(pack)).toBeGreaterThan(2);
    });

    it('swapped joint order in the skin', async () => {
      const pack = await fixturePack();
      const joints = pack.skins[0].joints;
      [joints[2], joints[3]] = [joints[3], joints[2]];
      expect(worstMm(pack)).toBeGreaterThan(2);
    });

    it('a missing parent transform', async () => {
      const pack = await fixturePack();
      const head = pack.nodes.findIndex((node) => node.name === 'j05_head');
      pack.nodes[head].parent = -1;
      expect(worstMm(pack)).toBeGreaterThan(2);
    });
  });
});
