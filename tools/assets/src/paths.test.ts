import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot, runtimeAssetsDir } from './paths';

// A wrong root would not fail loudly: `assets:check` would look at a folder that is not there.
describe('paths', () => {
  it('finds the repository root from where the tool lives', () => {
    expect(existsSync(path.join(repoRoot, 'tools/assets/src/paths.ts'))).toBe(true);
    expect(existsSync(path.join(repoRoot, 'package.json'))).toBe(true);
  });

  it('keeps the runtime assets in the folder the web app serves', () => {
    expect(path.relative(repoRoot, runtimeAssetsDir)).toBe(
      path.join('apps', 'web', 'public', 'assets'),
    );
    expect(existsSync(path.join(repoRoot, 'apps/web/package.json'))).toBe(true);
  });
});
