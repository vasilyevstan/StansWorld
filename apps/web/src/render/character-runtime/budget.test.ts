import { describe, expect, it } from 'vitest';
import { BUDGET_LIMITS, checkBudget, type BuiltFile } from './budget';

const KB = 1024;
const file = (name: string, kind: BuiltFile['kind'], gzipKb: number): BuiltFile => ({
  name,
  kind,
  gzipBytes: gzipKb * KB,
});
const limits = { entryBytes: 450 * KB, runtimeBytes: 90 * KB, totalBytes: 2048 * KB };

describe('checkBudget', () => {
  const ok = [
    file('index.js', 'entry', 200),
    file('scene.js', 'other', 150),
    file('runtime.js', 'runtime', 80),
    file('basis_transcoder.wasm', 'decoder', 245),
  ];

  it('passes a build inside every limit', () => {
    expect(checkBudget(ok, limits)).toEqual([]);
  });

  it('accepts a size exactly at a limit and names the one that is one byte over', () => {
    const at = [file('index.js', 'entry', 450), file('runtime.js', 'runtime', 90)];
    expect(checkBudget(at, limits)).toEqual([]);
    const over = [
      { ...at[0], gzipBytes: 450 * KB + 1 },
      { ...at[1], gzipBytes: 90 * KB + 1 },
    ];
    const findings = checkBudget(over, limits);
    expect(findings).toHaveLength(2);
    expect(findings[0]).toContain('index.js');
    expect(findings[1]).toContain('runtime.js');
  });

  it('judges the total of app and decoders', () => {
    const big = [...ok, file('more.js', 'other', 1600)];
    expect(checkBudget(big, limits)).toEqual([expect.stringContaining('total')]);
  });

  it('refuses a build with no entry or no runtime chunk rather than passing it', () => {
    expect(checkBudget([file('runtime.js', 'runtime', 10)], limits)[0]).toContain('entry');
    expect(checkBudget([file('index.js', 'entry', 10)], limits)[0]).toContain('runtime');
  });

  it('accepts every limit at the limit and refuses it one byte over', () => {
    const at = (name: string, kind: BuiltFile['kind'], bytes: number): BuiltFile => ({
      name,
      kind,
      gzipBytes: bytes,
    });
    const tight = { entryBytes: 100, runtimeBytes: 50, totalBytes: 160 };
    const build = (entry: number, runtime: number, other: number) => [
      at('index.js', 'entry', entry),
      at('runtime.js', 'runtime', runtime),
      at('more.js', 'other', other),
    ];
    expect(checkBudget(build(100, 50, 0), tight)).toEqual([]);
    expect(checkBudget(build(101, 50, 0), tight)).toEqual([expect.stringContaining('index.js')]);
    expect(checkBudget(build(100, 51, 0), tight)).toEqual([expect.stringContaining('runtime.js')]);
    expect(checkBudget(build(80, 40, 40), tight)).toEqual([]);
    expect(checkBudget(build(80, 40, 41), tight)).toEqual([expect.stringContaining('total')]);
  });

  it('has the limits the brief names', () => {
    expect(BUDGET_LIMITS.entryBytes).toBe(450 * KB);
    expect(BUDGET_LIMITS.totalBytes).toBe(2048 * KB);
    expect(BUDGET_LIMITS.runtimeBytes).toBeGreaterThan(0);
  });
});
