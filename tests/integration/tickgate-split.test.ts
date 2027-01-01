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
  const count = (name: string): number => steps.filter((s) => s === `npm run ${name}`).length;
  const at = (name: string): number => steps.indexOf(`npm run ${name}`);
  for (const name of ['test:integration', 'test:tickgate']) {
    if (count(name) === 0) problems.push(`check does not run ${name}`);
    else if (count(name) > 1)
      problems.push(`check runs npm run ${name} ${count(name)} times, not exactly once`);
  }
  if (count('test:tickgate') === 1 && count('test:integration') === 1) {
    if (at('test:tickgate') !== at('test:integration') + 1) {
      problems.push('the tick gate does not directly follow test:integration');
    }
  }
  for (const [name, body] of Object.entries(scripts)) {
    if (name !== 'check' && body.includes('npm run test:tickgate')) {
      problems.push(`script ${name} also runs npm run test:tickgate`);
    }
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

  it('NEGATIVE: a second gate step in check, or the gate hidden in another script, is refused', () => {
    const good = {
      test: 'vitest run packages apps tools',
      lint: 'eslint .',
      'test:integration': `vitest run tests/integration --exclude ${GATE}`,
      'test:tickgate': `vitest run ${GATE}`,
      check: 'npm test && npm run test:integration && npm run test:tickgate',
    };
    expect(splitProblems(good)).toEqual([]);
    // X01: the first match is adjacent to the suite, a second one runs the gate again.
    expect(splitProblems({ ...good, check: `${good.check} && npm run test:tickgate` })).toEqual([
      'check runs npm run test:tickgate 2 times, not exactly once',
    ]);
    expect(splitProblems({ ...good, check: `${good.check} && npm run test:integration` })).toEqual([
      'check runs npm run test:integration 2 times, not exactly once',
    ]);
    // The gate command in any other script runs the gate beside other work.
    expect(splitProblems({ ...good, lint: 'eslint . && npm run test:tickgate' })).toEqual([
      'script lint also runs npm run test:tickgate',
    ]);
    expect(
      splitProblems({ ...good, test: 'vitest run packages && npm run test:tickgate' }),
    ).toEqual(['script test also runs npm run test:tickgate']);
  });
});

// The CI job that calls `npm run check` must be the only place the integration suite runs; a step
// that runs the folder beside it would run the tick gate next to other files.
const DRAFT_SKIP =
  "github.event_name != 'pull_request' || github.event.pull_request.draft == false";

const canFail = (key: string): boolean =>
  key.startsWith('continue-on-error:') && !/^continue-on-error:\s*false\s*$/.test(key);

export function ciProblems(workflow: string): string[] {
  const lines = workflow.split('\n');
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
  const indent = (line: string): number => line.length - line.trimStart().length;
  const run = lines.findIndex((l) => /^\s*(-\s*)?run:\s*npm run check\s*$/.test(l));
  if (run < 0) return problems;
  // The step starts at its dash line (the run key may follow an `if:` key) and ends at the next
  // line at the dash indentation or lower.
  let at = run;
  while (at > 0 && !/^\s*-\s/.test(lines[at])) at--;
  const dash = indent(lines[at]);
  const stepKeys: string[] = [lines[at].trim().replace(/^-\s*/, '')];
  for (
    let i = at + 1;
    i < lines.length && (lines[i].trim() === '' || indent(lines[i]) > dash);
    i++
  ) {
    if (indent(lines[i]) === dash + 2) stepKeys.push(lines[i].trim());
  }
  if (stepKeys.some((k) => k.startsWith('if:'))) {
    problems.push('the `npm run check` step has an if condition');
  }
  if (stepKeys.some(canFail)) {
    problems.push('the `npm run check` step has continue-on-error');
  }
  // The job: the keys at the indentation of `steps:`, in the block that holds this step.
  let steps = at;
  while (steps >= 0 && !(/^\s*steps:\s*$/.test(lines[steps]) && indent(lines[steps]) < dash))
    steps--;
  if (steps < 0) return problems;
  const keyIndent = indent(lines[steps]);
  let start = steps;
  while (start > 0 && indent(lines[start - 1]) >= keyIndent) start--;
  const jobKeys: string[] = [];
  for (
    let i = start;
    i < lines.length && (lines[i].trim() === '' || indent(lines[i]) >= keyIndent);
    i++
  ) {
    if (indent(lines[i]) === keyIndent) jobKeys.push(lines[i].trim());
  }
  const jobIf = jobKeys.find((k) => k.startsWith('if:'));
  if (jobIf !== undefined && jobIf !== `if: ${DRAFT_SKIP}`) {
    problems.push(
      'the job of the `npm run check` step has an if condition other than the draft skip',
    );
  }
  if (jobKeys.some(canFail)) {
    problems.push('the job of the `npm run check` step has continue-on-error');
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

  const DRAFT = "github.event_name != 'pull_request' || github.event.pull_request.draft == false";
  const workflow = (job: string[], step: string[]): string =>
    [
      'jobs:',
      '  check:',
      ...job.map((l) => `    ${l}`),
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: npm ci',
      '      - run: npm run check',
      ...step.map((l) => `        ${l}`),
      '  other:',
      '    if: false',
      '    steps:',
      '      - run: npm run lint',
      '',
    ].join('\n');

  it('NEGATIVE: a step or job that can skip or ignore the check is refused (X02)', () => {
    expect(ciProblems(workflow([`if: ${DRAFT}`], []))).toEqual([]);
    expect(ciProblems(workflow([], []))).toEqual([]);
    expect(ciProblems(workflow([], ['if: ${{ false }}']))).toEqual([
      'the `npm run check` step has an if condition',
    ]);
    expect(ciProblems(workflow([], ['continue-on-error: true']))).toEqual([
      'the `npm run check` step has continue-on-error',
    ]);
    expect(ciProblems(workflow([], ['continue-on-error: false']))).toEqual([]);
    expect(ciProblems(workflow(['if: ${{ false }}'], []))).toEqual([
      'the job of the `npm run check` step has an if condition other than the draft skip',
    ]);
    expect(ciProblems(workflow([`if: ${DRAFT} && false`], []))).toEqual([
      'the job of the `npm run check` step has an if condition other than the draft skip',
    ]);
    expect(ciProblems(workflow(['continue-on-error: true'], []))).toEqual([
      'the job of the `npm run check` step has continue-on-error',
    ]);
    // The condition written before the run key is the same step.
    const ifFirst = workflow([], []).replace(
      '      - run: npm run check',
      '      - if: ${{ false }}\n        run: npm run check',
    );
    expect(ciProblems(ifFirst)).toEqual(['the `npm run check` step has an if condition']);
  });
});
