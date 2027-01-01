import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoRoot } from './paths';
import { TARGETS, checksForTarget, findTarget, loadChecks } from './targets';

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'sw-targets-'));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const inherited = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];

describe('the fixture target', () => {
  it('is built and checked but never promoted into the runtime assets', () => {
    expect(TARGETS.fixture.promote).toBe(false);
  });
});

/** A target whose rig file is `contents` written below the scratch folder (paths are repo-relative). */
async function targetWithRig(contents: string) {
  const file = path.join(scratch, 'broken.rig.json');
  await writeFile(file, contents);
  return { ...TARGETS.fixture, name: 'broken', rig: path.relative(repoRoot, file) };
}

describe('findTarget', () => {
  it('finds every registered target under its own name', () => {
    for (const [key, target] of Object.entries(TARGETS)) {
      expect(findTarget(key)).toBe(target);
      expect(target.name).toBe(key);
    }
  });

  it.each([undefined, ''])('asks for a target when given %j', (name) => {
    expect(() => findTarget(name)).toThrow(/^a target is required; targets: fixture$/);
  });

  it('names the target it does not know and lists the ones it does', () => {
    expect(() => findTarget('nope')).toThrow('unknown target "nope"; targets: fixture');
  });

  it.each(inherited)('does not mistake the inherited name %s for a target', (name) => {
    expect(() => findTarget(name)).toThrow(`unknown target "${name}"`);
  });
});

describe('loadChecks', () => {
  it('reads the committed rig, which agrees with the LOD joints the target declares', async () => {
    const checks = await loadChecks(TARGETS.fixture);
    expect(checks.rig.lods).toEqual(TARGETS.fixture.rigLods);
    expect(checks.rig.joints.length).toBeGreaterThan(0);
    expect(checks.parts).toBe(TARGETS.fixture.checks.parts);
    expect(checks.bands).toBe(TARGETS.fixture.checks.bands);
    expect(checks.density).toBe(TARGETS.fixture.checks.density);
  });

  it('tells how to create a rig file that is missing', async () => {
    const ghost = { ...TARGETS.fixture, name: 'ghost', rig: 'assets/blender/fixtures/ghost.json' };
    const error = await loadChecks(ghost).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'the rig file assets/blender/fixtures/ghost.json cannot be read; create it with "npm run assets:rig-baseline -- ghost"',
    );
    expect(((error as Error).cause as NodeJS.ErrnoException).code).toBe('ENOENT');
  });

  it.each([
    ['text that is not JSON', '{'],
    ['JSON that is not a rig contract', '{}'],
  ])('refuses a rig file holding %s', async (_title, contents) => {
    await expect(loadChecks(await targetWithRig(contents))).rejects.toThrow();
  });
});

describe('checksForTarget', () => {
  it('gives the checks of a registered target, with its rig', async () => {
    const checks = await checksForTarget('fixture');
    expect(checks?.rig.lods).toEqual(TARGETS.fixture.rigLods);
  });

  it.each(['unknown', ...inherited])('has nothing for the name %s', async (name) => {
    expect(await checksForTarget(name)).toBeUndefined();
  });
});
