import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readDecodedPack } from './decodedPack';
import { createIO } from './loader';
import { type PoseOracle, compareToOracle } from './poseOracle';

/**
 * E2, local and printed: the evaluator on a built pack against Blender's own depsgraph vertices.
 * Usage: tsx tools/assets/src/e2.ts <run folder of a kept build> <oracle.json from pose_oracle.py>
 */
async function main(): Promise<void> {
  const [runDir, oracleFile] = process.argv.slice(2);
  if (!runDir || !oracleFile) throw new Error('usage: e2.ts <run folder> <oracle.json>');
  const io = await createIO();
  const pack = readDecodedPack(await io.read(path.join(runDir, 'out/characters/cosmonaut.gltf')));
  const oracle = JSON.parse(await readFile(oracleFile, 'utf8')) as PoseOracle;
  const report = compareToOracle(pack, oracle);
  const mm = (v: number) => v.toFixed(3);
  console.log(`E2 vertices ${report.vertices}, worst rest match ${mm(report.matchWorstMm)} mm, matched by position alone ${report.unmatchedByLabel}`);
  for (const [clip, s] of Object.entries(report.perClip)) {
    console.log(`E2 ${clip}: max ${mm(s.max)} mm, p99 ${mm(s.p99)} mm (frames ${oracle.frames[clip].join(' ')})`);
  }
  console.log(`E2 all: max ${mm(report.overall.max)} mm, p99 ${mm(report.overall.p99)} mm`);
  for (const [name, worst] of Object.entries(report.perMesh).sort((a, b) => b[1] - a[1]).slice(0, 8)) {
    console.log(`E2 mesh ${name}: max ${mm(worst)} mm`);
  }
  console.log(`E2 worst vertex: ${report.worstVertex}`);
  console.log(`E2 liar (oracle with no action, the bind pose): max ${mm(report.bindPose.max)} mm, p99 ${mm(report.bindPose.p99)} mm`);
  for (const finding of report.findings) console.log(finding);
  process.exitCode = report.findings.length > 0 ? 1 : 0;
}

await main();
