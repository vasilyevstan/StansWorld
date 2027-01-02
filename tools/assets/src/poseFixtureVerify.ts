import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { runBlender } from './blender';
import { repoRoot } from './paths';
import { POSE_FIXTURE, type PoseFixture } from './poseFixture';
import { type BuildEnvironment, preflight } from './scratch';

/** Blender writes the same numbers every run; anything beyond rounding means the fixture is stale. */
export const FIXTURE_TOLERANCE_MM = 0.05;

const FIXTURE_SCRIPT = 'assets/blender/fixtures/pose_fixture.py';

/** What differs between the committed fixture and one Blender just derived from its script. */
export function comparePoseFixtures(committed: PoseFixture, fresh: PoseFixture): string[] {
  const findings: string[] = [];
  const worst = (a: number[][], b: number[][]) =>
    Math.max(...a.flatMap((p, i) => p.map((v, k) => Math.abs(v - (b[i]?.[k] ?? Infinity)))));
  if (committed.rest.length !== fresh.rest.length || committed.glb !== fresh.glb) {
    findings.push("the pose fixture's GLB or vertex count differs from what Blender derives now");
  }
  const names = new Set([...Object.keys(committed.clips), ...Object.keys(fresh.clips)]);
  for (const name of names) {
    const a = committed.clips[name];
    const b = fresh.clips[name];
    if (!a || !b || a.frames.join() !== b.frames.join()) {
      findings.push(
        `the pose fixture clip "${name}" has different frames than Blender derives now`,
      );
      continue;
    }
    for (const frame of a.frames) {
      const mm = 1000 * worst(a.vertices[String(frame)], b.vertices[String(frame)]);
      if (!(mm <= FIXTURE_TOLERANCE_MM)) {
        findings.push(
          `the pose fixture clip "${name}" frame ${frame} is ${mm.toFixed(3)} mm from what Blender derives now (at most ${FIXTURE_TOLERANCE_MM})`,
        );
      }
    }
  }
  return findings;
}

/** Re-derives the E1 fixture with Blender and compares it with the committed file. */
export async function verifyPoseFixture(environment: BuildEnvironment): Promise<string[]> {
  await preflight(environment, { needsBlender: true });
  const runDir = await mkdtemp(path.join(environment.scratchDir, 'pose-fixture-'));
  const out = path.join(runDir, 'pose_fixture.json');
  await runBlender(environment, {
    script: path.join(repoRoot, FIXTURE_SCRIPT),
    args: ['--out', out],
    logPath: path.join(runDir, 'blender.log'),
  });
  const findings = comparePoseFixtures(
    JSON.parse(await readFile(POSE_FIXTURE, 'utf8')) as PoseFixture,
    JSON.parse(await readFile(out, 'utf8')) as PoseFixture,
  );
  if (findings.length === 0) await rm(runDir, { recursive: true, force: true });
  return findings;
}
