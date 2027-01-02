import { describe, expect, it } from 'vitest';
import {
  ORACLE_MATCH_MM,
  ORACLE_TOLERANCE_MM,
  type PoseOracle,
  compareToOracle,
} from './poseOracle';
import { fixturePack, readPoseFixture } from './poseFixture';

/** The E1 fixture holds Blender's own depsgraph vertices, which is exactly what the E2 oracle file holds. */
function oracleFromFixture(): PoseOracle {
  const fixture = readPoseFixture();
  const clips: PoseOracle['objects'][string]['clips'] = {};
  const frames: PoseOracle['frames'] = {};
  for (const [name, { frames: list, vertices }] of Object.entries(fixture.clips)) {
    frames[name] = list;
    clips[name] = Object.fromEntries(
      list.map((frame) => [String(frame), vertices[String(frame)].flat()]),
    );
  }
  return { frames, objects: { body_lod0: { rest: fixture.rest.flat(), clips } } };
}

describe('the E2 comparison with Blender vertices', () => {
  it('passes the real Blender vertices of the fixture and reports its own numbers', async () => {
    const report = compareToOracle(await fixturePack(), oracleFromFixture());
    expect(report.findings).toEqual([]);
    expect(report.vertices).toBeGreaterThan(0);
    expect(report.overall.max).toBeLessThan(0.05);
    expect(report.matchWorstMm).toBeLessThan(ORACLE_MATCH_MM);
    expect(Object.keys(report.perClip)).toEqual(['linear', 'step']);
  });

  it('fails an oracle taken with no action assigned (the bind pose) and says it is the liar that separates', async () => {
    const oracle = oracleFromFixture();
    const object = oracle.objects.body_lod0;
    for (const frames of Object.values(object.clips)) {
      for (const key of Object.keys(frames)) frames[key] = object.rest;
    }
    const report = compareToOracle(await fixturePack(), oracle);
    expect(report.findings.join('\n')).toContain('the evaluator differs from Blender by');
    expect(report.overall.max).toBeGreaterThan(5 * ORACLE_TOLERANCE_MM);
  });

  it('fails one vertex 1 mm from Blender in one frame', async () => {
    const oracle = oracleFromFixture();
    oracle.objects.body_lod0.clips.linear['6'][4] += 0.001;
    const report = compareToOracle(await fixturePack(), oracle);
    expect(report.overall.max).toBeGreaterThan(0.99);
    expect(report.findings.join('\n')).toContain('the evaluator differs from Blender by');
  });

  it('fails a pack vertex that no oracle vertex is near, an oracle mesh the pack lacks and a pack lod0 mesh with no oracle', async () => {
    const moved = oracleFromFixture();
    moved.objects.body_lod0.rest = moved.objects.body_lod0.rest.map((v) => v + 0.01);
    expect(compareToOracle(await fixturePack(), moved).findings.join('\n')).toContain(
      'mm from any oracle vertex',
    );
    const extra = oracleFromFixture();
    extra.objects.ghost_lod0 = extra.objects.body_lod0;
    expect(compareToOracle(await fixturePack(), extra).findings).toContain(
      'E2: the oracle mesh ghost_lod0 is not in the pack',
    );
    const empty = oracleFromFixture();
    empty.objects = {};
    expect(compareToOracle(await fixturePack(), empty).findings).toContain(
      'E2: the pack mesh body_lod0 has no oracle',
    );
  });
});
