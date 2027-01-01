import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The tick gate measures on an otherwise idle machine, so `npm run check` runs it alone, after the
// rest of the integration suite: the file is excluded from one step and is the only file of the other.

const GATE = 'tests/integration/bot-tick-time.test.ts';
const EXACT = `test:integration is not exactly \`vitest run tests/integration --exclude ${GATE}\``;

export function splitProblems(scripts: Record<string, string>): string[] {
  const problems: string[] = [];
  const rest = scripts['test:integration'] ?? '';
  const alone = scripts['test:tickgate'] ?? '';
  if (!rest.includes(`--exclude ${GATE}`))
    problems.push('the tick gate is not excluded from test:integration');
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
});
