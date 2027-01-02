import { describe, expect, it } from 'vitest';
import { evaluatePose } from './poseEvaluator';
import { type PoseFixture, fixturePack, readPoseFixture, worstMm } from './poseFixture';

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

  describe('the reported error', () => {
    /** A fixture whose expected vertices are the evaluator's own, one Blender vertex per pack vertex. */
    const selfFixture = async () => {
      const pack = await fixturePack();
      const raw = pack.meshes[0].primitives[0].positions;
      const base = readPoseFixture();
      const rest = Array.from({ length: raw.length / 3 }, (_, v) =>
        Array.from(raw.slice(v * 3, v * 3 + 3)),
      );
      const clips: PoseFixture['clips'] = {};
      for (const [name, { frames }] of Object.entries(base.clips)) {
        clips[name] = { frames, vertices: {} };
        for (const frame of frames) {
          const posed = evaluatePose(pack, name, frame / 30)[0].positions[0];
          clips[name].vertices[String(frame)] = rest.map((_, v) =>
            Array.from(posed.slice(v * 3, v * 3 + 3)),
          );
        }
      }
      return { pack, fixture: { ...base, rest, clips } };
    };

    // P60
    it('is zero for itself and exactly 1.000 mm for a vertex displaced by 1 mm', async () => {
      const { pack, fixture } = await selfFixture();
      expect(worstMm(pack, fixture)).toBeLessThan(0.001);
      fixture.clips.linear.vertices['6'].forEach((expected) => {
        expected[1] += 0.001;
      });
      expect(worstMm(pack, fixture)).toBeCloseTo(1, 3);
    });

    // P61
    it('is an error when a pack vertex has no Blender counterpart', async () => {
      const { pack, fixture } = await selfFixture();
      const [first] = fixture.rest;
      const without = fixture.rest.filter(
        (r) => Math.hypot(r[0] - first[0], r[1] - first[1], r[2] - first[2]) > 1e-6,
      );
      expect(without.length).toBeLessThan(fixture.rest.length);
      expect(() => worstMm(pack, { ...fixture, rest: without })).toThrow(
        /matches no Blender vertex/,
      );
      expect(() => worstMm(pack, { ...fixture, rest: [first] })).toThrow(
        /matches no Blender vertex/,
      );
    });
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
