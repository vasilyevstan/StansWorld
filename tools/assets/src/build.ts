import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { format, resolveConfig } from 'prettier';
import { runBlender } from './blender';
import { checkRuntimeAssets } from './check';
import { diskReader, readInside, replaceFile } from './files';
import { checkRuntimePack } from './format';
import { rigFromDocument } from './gates/rig';
import { parseRigContract } from './gates/rigContract';
import { encodeKtx2 } from './ktx';
import { createIO } from './loader';
import type { Manifest } from './manifest';
import { optimise } from './optimise';
import { checkPipelineFidelity } from './gates/poseFidelity';
import { repoRoot, runtimeAssetsDir } from './paths';
import { verifyBand } from './bandVerify';
import { verifyPoseFixture } from './poseFixtureVerify';
import { verifyPoseOracle } from './poseOracleVerify';
import { assembleTree, promoteTree } from './release';
import { type BuildEnvironment, preflight } from './scratch';
import { type Target, checksForTarget, loadChecks } from './targets';
import { compareBuilds, undetectedMutations } from './verify';

export interface BuildResult {
  findings: string[];
  /** Holds `stage`, `out` and `tree`; a failed build leaves it in place so the files can be inspected. */
  runDir: string;
  /** The runtime folder this build produced. */
  tree: string;
  manifest: Manifest | null;
  promoted: boolean;
}

/** A run folder on the scratch drive holding the target's Blender output in `stage`. */
async function runBlenderStage(
  target: Target,
  environment: BuildEnvironment,
): Promise<{ runDir: string; stageDir: string }> {
  await preflight(environment, { needsBlender: true });
  const runDir = await mkdtemp(path.join(environment.scratchDir, `build-${target.name}-`));
  const stageDir = path.join(runDir, 'stage');
  await mkdir(stageDir);
  await runBlender(environment, {
    script: path.join(repoRoot, target.script),
    args: ['--out', stageDir],
    logPath: path.join(runDir, 'blender.log'),
  });
  return { runDir, stageDir };
}

/**
 * Blender, then the optimiser and its gates, then the runtime gates on the whole folder a
 * promotion would leave behind. Only a build that passed everything is promoted.
 */
export async function buildTarget(
  target: Target,
  environment: BuildEnvironment,
  options: { promote: boolean; keep: boolean },
): Promise<BuildResult> {
  const { runDir, stageDir } = await runBlenderStage(target, environment);
  const out = path.join(runDir, 'out');
  const tree = path.join(runDir, 'tree');
  const failed = (findings: string[]): BuildResult => ({
    findings,
    runDir,
    tree,
    manifest: null,
    promoted: false,
  });

  const optimised = await optimise({
    stageDir,
    stem: target.stem,
    outDir: out,
    pack: target.pack,
    target: target.name,
    checks: await loadChecks(target),
    quantiseTexcoord: target.quantiseTexcoord,
    encode: (image, slot) => encodeKtx2(image, slot, runDir),
  });
  if (optimised.findings.length > 0) return failed(optimised.findings);

  if (target.checksClipFidelity) {
    const io = await createIO();
    const intermediate = await io.readBinary(await readInside(stageDir, `${target.stem}.glb`));
    const written = await io.read(path.join(out, optimised.gltf));
    const drift = checkPipelineFidelity(intermediate, written);
    if (drift.length > 0) return failed(drift);
  }
  const pack = await checkRuntimePack(optimised.gltf, diskReader(out));
  if (pack.findings.length > 0) return failed(pack.findings);

  const promoting = options.promote && target.promote;
  const assembly = await assembleTree({
    out,
    tree,
    base: promoting ? runtimeAssetsDir : null,
    gltf: optimised.gltf,
    pack,
    record: optimised.record,
  });
  const checked = await checkRuntimeAssets(tree, checksForTarget);
  if (checked.findings.length > 0) return failed(checked.findings);

  if (promoting) await promoteTree(tree, runtimeAssetsDir, assembly);
  if (!options.keep) await rm(runDir, { recursive: true, force: true });
  return { findings: [], runDir, tree, manifest: assembly.manifest, promoted: promoting };
}

/**
 * Write the committed rig file from a fresh Blender export; a reviewer diffs it like any other
 * contract. The export must read back as a valid contract, and the file is replaced in one step,
 * so a bad export never overwrites a good rig.
 */
export async function rigBaseline(target: Target, environment: BuildEnvironment): Promise<string> {
  const { runDir, stageDir } = await runBlenderStage(target, environment);
  try {
    const document = await (
      await createIO()
    ).readBinary(await readInside(stageDir, `${target.stem}.glb`));
    const rig = rigFromDocument(document, target.rigLods);
    const json = JSON.stringify(rig);
    try {
      parseRigContract(JSON.parse(json));
    } catch (error) {
      throw new Error(
        `the exported rig is not a valid contract (${(error as Error).message}); ${target.rig} was not changed`,
        { cause: error },
      );
    }
    const file = path.join(repoRoot, target.rig);
    // Formatted like the rest of the repository, so `format:check` accepts a regenerated file.
    const options = (await resolveConfig(file)) ?? {};
    await replaceFile(file, await format(json, { ...options, filepath: file }));
    return target.rig;
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
}

/**
 * G7 (two builds of the same sources write identical files) and a self-test of the checker on the
 * real output: a damaged copy of the tree must fail.
 */
export async function verifyTarget(
  target: Target,
  environment: BuildEnvironment,
): Promise<string[]> {
  const first = await buildTarget(target, environment, { promote: false, keep: true });
  const second = await buildTarget(target, environment, { promote: false, keep: true });
  const findings = [...first.findings, ...second.findings];
  if (target.verifiesPoseFixture) findings.push(...(await verifyPoseFixture(environment)));
  if (target.verifiesPoseOracle && first.findings.length === 0) {
    findings.push(
      ...(await verifyPoseOracle(environment, path.join(first.tree, `${target.pack}.gltf`))),
    );
  }
  if (target.verifiesBand && first.findings.length === 0) {
    findings.push(...(await verifyBand(path.join(first.tree, `${target.pack}.gltf`))));
  }
  try {
    if (first.manifest && second.manifest) {
      findings.push(...compareBuilds(first.manifest, second.manifest));
      findings.push(
        ...(await undetectedMutations(first.tree, first.runDir, async (root) => {
          return (await checkRuntimeAssets(root, checksForTarget)).findings;
        })),
      );
    }
  } finally {
    if (findings.length === 0) {
      await rm(first.runDir, { recursive: true, force: true });
      await rm(second.runDir, { recursive: true, force: true });
    }
  }
  return findings;
}
