import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readDecodedPack } from './decodedPack';
import { createIO } from './loader';
import {
  type CompareOptions,
  E2B_MAX_MM,
  E2B_P99_MM,
  type PoseOracle,
  compareToOracle,
  judgeE2b,
} from './poseOracle';

/**
 * E2a, E2b and their controls, local and printed (GA14). Usage: tsx tools/assets/src/e2run.ts <run folder> <oracle.json>
 */
async function main(): Promise<void> {
  const [runDir, oracleFile] = process.argv.slice(2);
  if (!runDir || !oracleFile) throw new Error('usage: e2run.ts <run folder> <oracle.json>');
  const io = await createIO();
  const pack = readDecodedPack(await io.read(path.join(runDir, 'out/characters/cosmonaut.gltf')));
  const oracle = JSON.parse(await readFile(oracleFile, 'utf8')) as PoseOracle;
  const mm = (v: number) => v.toFixed(3);
  const run = (label: string, options: CompareOptions, detail = false) => {
    const r = compareToOracle(pack, oracle, options);
    const clips = Object.entries(r.perClip)
      .map(([clip, s]) => `${clip} ${mm(s.max)}/${mm(s.p99)}`)
      .join(', ');
    console.log(
      `${label}: max ${mm(r.overall.max)} mm, p99 ${mm(r.overall.p99)} mm | per clip max/p99: ${clips}`,
    );
    if (detail) {
      console.log(
        `  vertices ${r.vertices}, rest match worst ${mm(r.matchWorstMm)} mm, tie-broken ${r.tieBroken}, weight gap unresolved ${r.unmatchedByLabel}, Blender weight on joints the pack drops: max ${r.omittedMax.toFixed(4)}, vertices above 0.002: ${r.omittedCount}`,
      );
      console.log(`  worst: ${r.worstVertex}`);
      console.log(`  bind-pose liar: max ${mm(r.bindPose.max)}, p99 ${mm(r.bindPose.p99)}`);
      for (const [name, worst] of Object.entries(r.perMesh)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)) {
        console.log(`  mesh ${name}: max ${mm(worst)}`);
      }
    }
    return r;
  };
  const e2a = run(
    'E2a literal (Blender float weights on the pack four joints, renormalised)',
    { weights: 'blender' },
    true,
  );
  const full = run(
    'E2a exact (every Blender weight, dropped joints posed separately and added)',
    { weights: 'blenderFull' },
    true,
  );
  run('E2a exact liar, one frame late', { weights: 'blenderFull', timeShiftFrames: 1 });
  const b = run('E2b (pack 8-bit weights)', { weights: 'pack' }, true);
  console.log(
    `E2b judged against max ${E2B_MAX_MM} / p99 ${E2B_P99_MM}: ${judgeE2b(b).join('; ') || 'passes'}`,
  );
  for (const bits of [7, 6, 5]) {
    const c = run(`E2b control, weights re-quantised to ${bits} bits`, {
      weights: 'pack',
      requantBits: bits,
    });
    console.log(
      `  judged: ${judgeE2b(c).length > 0 ? 'fails (separates)' : 'PASSES (does not separate)'}`,
    );
  }
  process.exitCode =
    full.overall.max <= 0.5 && full.overall.p99 <= 0.5 && judgeE2b(b).length === 0 ? 0 : 1;
  void e2a;
}

await main();
