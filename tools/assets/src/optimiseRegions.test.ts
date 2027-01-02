import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PackChecks } from './check';
import type { GltfJson } from './gltfJson';
import { imageSha256 } from './maps';
import { optimise } from './optimise';
import { SLOT_KTX, syntheticKtx2 } from './packTesting';
import { node, testContract } from './rigTesting';
import { exportedDocument, stage } from './stageTesting';

const bands = ['lod0', 'lod1', 'lod2'] as const;
const checks: PackChecks = {
  parts: { required: ['body'], bands },
  composition: ['body'],
  bands,
  rig: testContract,
  density: [{ material: /^mat_/, min: { lod0: 50, lod1: 50, lod2: 50 } }],
};

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'sw-regions-'));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('optimise keeps the body regions apart', () => {
  it('writes one primitive per region, in order, without joining or merging them', async () => {
    const doc = exportedDocument();
    const mesh = node(doc, 'body_lod0').getMesh()!;
    const [first] = mesh.listPrimitives();
    // Seven primitives on one material: the body's regions. Each moves so that none is a copy.
    for (let region = 1; region < 7; region++) {
      const copy = first.clone();
      const position = copy.getAttribute('POSITION')!.clone();
      position.setArray(
        position.getArray()!.map((value, i) => (i % 3 === 1 ? value + region : value)),
      );
      mesh.addPrimitive(copy.setAttribute('POSITION', position));
    }
    await stage(path.join(scratch, 'stage'), { doc });
    const result = await optimise({
      stageDir: path.join(scratch, 'stage'),
      stem: 'fixture',
      outDir: path.join(scratch, 'out'),
      pack: 'characters/fixture',
      target: 'test',
      checks,
      encode: async (image, slot) =>
        syntheticKtx2({
          ...SLOT_KTX[slot],
          width: image.width,
          height: image.height,
          salt: Number.parseInt(imageSha256(image).slice(0, 2), 16),
        }),
    });
    expect(result.findings).toEqual([]);
    const json = JSON.parse(
      await readFile(path.join(scratch, 'out', 'characters/fixture.gltf'), 'utf8'),
    ) as GltfJson;
    const body = json.nodes!.find((n) => n.name === 'body_lod0')!;
    const primitives = json.meshes![body.mesh!].primitives;
    expect(primitives).toHaveLength(7);
    expect(new Set(primitives.map((p) => p.material)).size).toBe(1);
    const lows = primitives.map(
      (p) => (json.accessors![p.attributes.POSITION] as unknown as { min: number[] }).min[1],
    );
    expect(lows).toEqual([...lows].sort((a, b) => a - b));
  });
});
