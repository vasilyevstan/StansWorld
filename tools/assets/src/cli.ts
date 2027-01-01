import { pathToFileURL } from 'node:url';
import { buildTarget, rigBaseline, verifyTarget } from './build';
import { checkRuntimeAssets } from './check';
import { runtimeAssetsDir } from './paths';
import { readBuildEnvironment } from './scratch';
import { installKtx } from './setupKtx';
import { TARGETS, checksForTarget, findTarget } from './targets';

const USAGE =
  'usage: assets <setup-ktx | build <target> [--no-promote] [--keep] | check | verify [target] | rig-baseline <target>>';

function fail(title: string, findings: string[]): void {
  console.error(`${title}:\n${findings.map((finding) => `  - ${finding}`).join('\n')}`);
  process.exitCode = 1;
}

export async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const flags = new Set(rest.filter((argument) => argument.startsWith('--')));
  const names = rest.filter((argument) => !argument.startsWith('--'));
  const environment = readBuildEnvironment();

  switch (command) {
    case 'setup-ktx': {
      console.log(`ktx ready: ${await installKtx(environment)}`);
      return;
    }
    case 'build': {
      const target = findTarget(names[0]);
      const result = await buildTarget(target, environment, {
        promote: !flags.has('--no-promote'),
        keep: flags.has('--keep'),
      });
      if (result.findings.length > 0) {
        fail(`build of ${target.name} failed (files kept in ${result.runDir})`, result.findings);
        return;
      }
      const files = Object.entries(result.manifest?.files ?? {});
      const bytes = files.reduce((sum, [, entry]) => sum + entry.bytes, 0);
      console.log(
        `built ${target.name}: ${files.length} files, ${bytes} bytes, ` +
          `${result.promoted ? `promoted to ${runtimeAssetsDir}` : 'not promoted'}` +
          `${flags.has('--keep') ? `; kept in ${result.runDir}` : ''}`,
      );
      return;
    }
    case 'check': {
      const { findings, note } = await checkRuntimeAssets(runtimeAssetsDir, checksForTarget);
      if (findings.length > 0) fail('assets:check failed', findings);
      else console.log(`assets:check ok${note ? ` (${note})` : ''}`);
      return;
    }
    case 'verify': {
      const targets = names.length > 0 ? names.map(findTarget) : Object.values(TARGETS);
      for (const target of targets) {
        const findings = await verifyTarget(target, environment);
        if (findings.length > 0) fail(`assets:verify ${target.name} failed`, findings);
        else
          console.log(
            `assets:verify ${target.name} ok: two builds identical, damaged trees rejected`,
          );
      }
      return;
    }
    case 'rig-baseline': {
      console.log(`wrote ${await rigBaseline(findTarget(names[0]), environment)}`);
      return;
    }
    default:
      throw new Error(USAGE);
  }
}

// Only when run as a script, so that a test can import `main`.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
