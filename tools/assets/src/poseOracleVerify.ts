import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { runBlender } from './blender';
import { readDecodedPack } from './decodedPack';
import { createIO } from './loader';
import { repoRoot } from './paths';
import { type PoseOracle, judgeOracle, oracleLiars } from './poseOracle';
import { type BuildEnvironment, preflight } from './scratch';

const ORACLE_SCRIPT = 'assets/blender/characters/pose_oracle.py';

/**
 * Runs Blender's depsgraph oracle and judges the pack a verify build just made against it: E2a, E2b and the liars
 * that show both can tell what they claim to (GA14). The finding list is empty only when all of them pass.
 */
export async function verifyPoseOracle(
  environment: BuildEnvironment,
  packFile: string,
): Promise<string[]> {
  await preflight(environment, { needsBlender: true });
  const runDir = await mkdtemp(path.join(environment.scratchDir, 'pose-oracle-'));
  const file = path.join(runDir, 'oracle.json');
  await runBlender(environment, {
    script: path.join(repoRoot, ORACLE_SCRIPT),
    args: ['--out', runDir, '--file', file],
    logPath: path.join(runDir, 'blender.log'),
  });
  const pack = readDecodedPack(await (await createIO()).read(packFile));
  const oracle = JSON.parse(await readFile(file, 'utf8')) as PoseOracle;
  const findings = [...judgeOracle(pack, oracle), ...oracleLiars(pack, oracle)];
  if (findings.length === 0) await rm(runDir, { recursive: true, force: true });
  return findings;
}
