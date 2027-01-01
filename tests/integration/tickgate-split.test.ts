import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The tick gate measures on an otherwise idle machine, so `npm run check` runs it alone, after the
// rest of the integration suite: the file is excluded from one step and is the only file of the other.

const GATE = 'tests/integration/bot-tick-time.test.ts';
const EXACT = `test:integration is not exactly \`vitest run tests/integration --exclude ${GATE}\``;

export function splitProblems(scripts: Record<string, string>): string[] {
  const problems: string[] = [];
  for (const name of ['test', 'test:integration', 'test:tickgate', 'check']) {
    if ((scripts[name] ?? '').includes('#')) problems.push(`${name} contains a comment`);
  }
  const rest = scripts['test:integration'] ?? '';
  const alone = scripts['test:tickgate'] ?? '';
  if (rest !== `vitest run tests/integration --exclude ${GATE}`) problems.push(EXACT);
  if ((scripts.test ?? '').includes('tests/integration'))
    problems.push('the unit step (`test`) names tests/integration');
  if (alone !== `vitest run ${GATE}`)
    problems.push('test:tickgate is not the tick gate file alone');
  const steps = (scripts.check ?? '').split('&&').map((step) => step.trim());
  const at = (name: string): number => steps.indexOf(`npm run ${name}`);
  if (at('test:integration') < 0) problems.push('check does not run test:integration');
  if (at('test:tickgate') < 0) problems.push('check does not run test:tickgate');
  if (at('test:tickgate') >= 0 && at('test:tickgate') !== at('test:integration') + 1) {
    problems.push('the tick gate does not directly follow test:integration');
  }
  return problems;
}

describe('the tick gate runs alone', () => {
  it('check runs the suite without the gate, then the gate alone, never skipped', () => {
    const file = resolve(__dirname, '../../package.json');
    const { scripts } = JSON.parse(readFileSync(file, 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(splitProblems(scripts)).toEqual([]);
  });

  it('NEGATIVE: the gate in both steps, in neither, or a weak exclusion is refused', () => {
    const good = {
      test: 'vitest run packages apps tools',
      'test:integration': `vitest run tests/integration --exclude ${GATE}`,
      'test:tickgate': `vitest run ${GATE}`,
      check: 'npm test && npm run test:integration && npm run test:tickgate',
    };
    expect(splitProblems(good)).toEqual([]);
    expect(splitProblems({ ...good, 'test:integration': 'vitest run tests/integration' })).toEqual([
      EXACT,
    ]);
    // A typo in the excluded path leaves the gate in both steps.
    expect(
      splitProblems({
        ...good,
        'test:integration': `vitest run tests/integration --exclude ${GATE}x`,
      }),
    ).toEqual([EXACT]);
    // A second exclusion hides another file from the first step.
    expect(
      splitProblems({
        ...good,
        'test:integration': `${good['test:integration']} --exclude tests/integration/bots.test.ts`,
      }),
    ).toEqual([EXACT]);
    // The unit step naming tests/integration would run the gate beside other files.
    expect(
      splitProblems({ ...good, test: 'vitest run packages apps tools tests/integration' }),
    ).toEqual(['the unit step (`test`) names tests/integration']);
    expect(splitProblems({ ...good, check: 'npm test && npm run test:integration' })).toEqual([
      'check does not run test:tickgate',
    ]);
    expect(splitProblems({ ...good, 'test:tickgate': 'vitest run tests/integration' })).toEqual([
      'test:tickgate is not the tick gate file alone',
    ]);
  });

  it('NEGATIVE: a comment in a script, which could hide an exclusion, is refused', () => {
    const good = {
      test: 'vitest run packages apps tools',
      'test:integration': `vitest run tests/integration --exclude ${GATE}`,
      'test:tickgate': `vitest run ${GATE}`,
      check: 'npm test && npm run test:integration && npm run test:tickgate',
    };
    expect(
      splitProblems({
        ...good,
        'test:integration': `vitest run tests/integration --exclude ${GATE} # note`,
      }),
    ).toEqual(['test:integration contains a comment', EXACT]);
    expect(splitProblems({ ...good, check: `${good.check} # done` })).toContain(
      'check contains a comment',
    );
    expect(splitProblems({ ...good, 'test:tickgate': `${good['test:tickgate']} #` })).toEqual([
      'test:tickgate contains a comment',
      'test:tickgate is not the tick gate file alone',
    ]);
    // An exclusion that only exists inside a comment is not an exclusion.
    expect(
      splitProblems({
        ...good,
        'test:integration': `vitest run tests/integration # --exclude ${GATE}`,
      }),
    ).toEqual(['test:integration contains a comment', EXACT]);
  });
});

// The CI job that calls `npm run check` must be the only place the integration suite runs; a step
// that runs the folder beside it would run the tick gate next to other files.
export function ciProblems(workflow: string): string[] {
  const runs = [...workflow.matchAll(/^\s*-?\s*run:\s*(.+?)\s*$/gm)].map((m) => m[1]);
  const problems: string[] = [];
  if (runs.filter((r) => r === 'npm run check').length !== 1) {
    problems.push('the workflow does not run `npm run check` exactly once');
  }
  for (const r of runs) {
    if (/tests\/integration|test:integration|test:tickgate|vitest/.test(r)) {
      problems.push(`a CI step runs tests on its own: ${r}`);
    }
  }
  return problems;
}

describe('the CI workflow runs the split through npm run check', () => {
  const file = resolve(__dirname, '../../.github/workflows/ci.yml');

  it('the check job runs npm run check and nothing else runs the integration folder', () => {
    expect(ciProblems(readFileSync(file, 'utf8'))).toEqual([]);
  });

  it('NEGATIVE: an integration-only CI, or a second integration step, is refused', () => {
    const only = '    steps:\n      - run: npm ci\n      - run: npm run test:integration\n';
    expect(ciProblems(only)).toEqual([
      'the workflow does not run `npm run check` exactly once',
      'a CI step runs tests on its own: npm run test:integration',
    ]);
    const extra = '      - run: npm run check\n      - run: npx vitest run tests/integration\n';
    expect(ciProblems(extra)).toEqual([
      'a CI step runs tests on its own: npx vitest run tests/integration',
    ]);
  });
});
