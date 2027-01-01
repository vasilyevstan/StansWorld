import { describe, expect, it } from 'vitest';
import { checkPackStructure } from './check';
import { tinyChecks } from './packTesting';
import { characterJson } from './testing';

describe('PackChecks.extra', () => {
  it('adds a target-specific gate to the structural findings', () => {
    const json = characterJson([{ node: 'body' }], ['lod0']);
    const findings = checkPackStructure(json, {
      ...tinyChecks,
      extra: () => ['target gate fired'],
    });
    expect(findings).toContain('target gate fired');
    expect(checkPackStructure(json, { ...tinyChecks })).not.toContain('target gate fired');
  });
});
