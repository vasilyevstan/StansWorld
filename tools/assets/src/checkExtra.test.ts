import { Document } from '@gltf-transform/core';
import { describe, expect, it } from 'vitest';
import { checkPackStructure } from './check';
import { tinyChecks } from './packTesting';
import { characterJson } from './testing';

describe('PackChecks.extra', () => {
  it('hands the decoded pack to the hook, and nothing when the caller has none', () => {
    const json = characterJson([{ node: 'body' }], ['lod0']);
    const checks = {
      ...tinyChecks,
      extra: (_json: unknown, decoded?: Document) => [decoded ? 'decoded' : 'no pack'],
    };
    expect(checkPackStructure(json, checks, new Document())).toContain('decoded');
    expect(checkPackStructure(json, checks)).toContain('no pack');
  });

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
