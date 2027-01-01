import { access, stat, statfs } from 'node:fs/promises';

export const DEFAULT_BLENDER_BIN = '/Applications/Blender.app/Contents/MacOS/Blender';
export const DEFAULT_SCRATCH_DIR = '/Volumes/BigMac_Ext/copilot_tmp/stansworld';
export const MIN_FREE_BYTES = 10 * 1024 ** 3;

export interface BuildEnvironment {
  blenderBin: string;
  scratchDir: string;
  minFreeBytes: number;
}

export function readBuildEnvironment(env: NodeJS.ProcessEnv = process.env): BuildEnvironment {
  return {
    blenderBin: env.BLENDER_BIN || DEFAULT_BLENDER_BIN,
    scratchDir: env.STANSWORLD_SCRATCH_DIR || DEFAULT_SCRATCH_DIR,
    minFreeBytes: MIN_FREE_BYTES,
  };
}

export class PreflightError extends Error {}

/**
 * Stops with a message instead of falling back to another disk: the internal disk is nearly full,
 * so a missing or full scratch folder must never be silently replaced.
 */
export async function preflight(
  environment: BuildEnvironment,
  options: { needsBlender: boolean },
): Promise<void> {
  const problems: string[] = [];

  if (options.needsBlender) {
    try {
      await access(environment.blenderBin);
    } catch {
      problems.push(`Blender not found at ${environment.blenderBin} (set BLENDER_BIN)`);
    }
  }

  try {
    if (!(await stat(environment.scratchDir)).isDirectory()) throw new Error('not a directory');
    const info = await statfs(environment.scratchDir);
    const free = info.bavail * info.bsize;
    if (free < environment.minFreeBytes) {
      problems.push(
        `scratch folder ${environment.scratchDir} has ${(free / 1024 ** 3).toFixed(1)} GB free, ` +
          `at least ${(environment.minFreeBytes / 1024 ** 3).toFixed(0)} GB needed`,
      );
    }
  } catch {
    problems.push(
      `scratch folder ${environment.scratchDir} does not exist (mount the drive or set STANSWORLD_SCRATCH_DIR)`,
    );
  }

  if (problems.length > 0) {
    throw new PreflightError(`asset build preflight failed:\n- ${problems.join('\n- ')}`);
  }
}
