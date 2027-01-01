import { pathToFileURL } from 'node:url';
import { buildTarget, rigBaseline, verifyTarget } from './build';
import { checkRuntimeAssets } from './check';
import { runtimeAssetsDir } from './paths';
import { readBuildEnvironment } from './scratch';
import { installKtx } from './setupKtx';
import { TARGETS, checksForTarget, findTarget } from './targets';

interface CommandSpec {
  /** What follows `assets ` in the usage line. */
  usage: string;
  /** The options it accepts; a missing operand is reported by whatever needs it. */
  flags: readonly string[];
  operands: number;
}

const COMMANDS = {
  'setup-ktx': { usage: 'setup-ktx', flags: [], operands: 0 },
  build: {
    usage: 'build <target> [--no-promote] [--keep]',
    flags: ['--no-promote', '--keep'],
    operands: 1,
  },
  check: { usage: 'check', flags: [], operands: 0 },
  verify: { usage: 'verify [target]', flags: [], operands: 1 },
  'rig-baseline': { usage: 'rig-baseline <target>', flags: [], operands: 1 },
} as const satisfies Record<string, CommandSpec>;

type CommandName = keyof typeof COMMANDS;

const USAGE = `usage: assets <${Object.values(COMMANDS)
  .map((spec) => spec.usage)
  .join(' | ')}>`;

function fail(title: string, findings: string[]): void {
  console.error(`${title}:\n${findings.map((finding) => `  - ${finding}`).join('\n')}`);
  process.exitCode = 1;
}

/** An unknown command, an unknown option or an operand too many is an error: nothing runs on a guess. */
export function parseArguments(argv: string[]): {
  command: CommandName;
  flags: Set<string>;
  operands: string[];
} {
  const [command, ...rest] = argv;
  if (command === undefined || !Object.hasOwn(COMMANDS, command)) throw new Error(USAGE);
  const spec: CommandSpec = COMMANDS[command as CommandName];
  const flags = new Set<string>();
  const operands: string[] = [];
  for (const argument of rest) {
    if (!argument.startsWith('-')) operands.push(argument);
    else if (spec.flags.includes(argument)) flags.add(argument);
    else
      throw new Error(`unknown option "${argument}" for ${command}\nusage: assets ${spec.usage}`);
  }
  if (operands.length > spec.operands) {
    throw new Error(
      `unexpected argument "${operands[spec.operands]}" for ${command}\nusage: assets ${spec.usage}`,
    );
  }
  return { command: command as CommandName, flags, operands };
}

export async function main(argv: string[]): Promise<void> {
  const { command, flags, operands } = parseArguments(argv);
  const environment = readBuildEnvironment();

  switch (command) {
    case 'setup-ktx': {
      console.log(`ktx ready: ${await installKtx(environment)}`);
      return;
    }
    case 'build': {
      const target = findTarget(operands[0]);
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
      const targets = operands.length > 0 ? operands.map(findTarget) : Object.values(TARGETS);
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
      console.log(`wrote ${await rigBaseline(findTarget(operands[0]), environment)}`);
      return;
    }
  }
}

// Only when run as a script, so that a test can import `main`.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
