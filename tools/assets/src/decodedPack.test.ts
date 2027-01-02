import { meshopt } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';
import { describe, expect, it } from 'vitest';
import { readDecodedPack } from './decodedPack';
import type { GltfJson } from './gltfJson';
import { createIO } from './loader';
import { evaluatePose } from './poseEvaluator';
import { skinnedDocument } from './poseTesting';

/** The document after the build's own compression (`optimise.ts` options), read back the way a client reads it. */
async function throughTheEncoder() {
  await MeshoptEncoder.ready;
  const io = await createIO();
  const doc = skinnedDocument();
  await doc.transform(
    meshopt({
      encoder: MeshoptEncoder,
      level: 'high',
      quantizationVolume: 'scene',
      quantizeTexcoord: 14,
    }),
  );
  const written = await io.writeJSON(doc);
  const reread = await io.readJSON({
    json: structuredClone(written.json),
    resources: written.resources,
  });
  return { json: written.json as unknown as GltfJson, decoded: readDecodedPack(reread) };
}

const maxMm = (a: Float32Array[], b: Float32Array[]) =>
  1000 *
  Math.max(...a.flatMap((positions, p) => Array.from(positions, (v, i) => Math.abs(v - b[p][i]))));

describe('the decoded-pack reader on data compressed by the real encoder', () => {
  it('reads the uncompressed document as plain numbers', async () => {
    const pack = readDecodedPack(skinnedDocument());
    expect(pack.nodes.map((node) => node.name)).toContain('j05_head');
    expect(pack.skins[0].joints.map((i) => pack.nodes[i].name)).toEqual([
      'j00_root',
      'j01_pelvis',
      'j02_spine1',
      'j05_head',
    ]);
    expect(pack.meshes).toHaveLength(1);
    expect(pack.meshes[0].primitives[0].positions).toHaveLength(24 * 3);
    expect(pack.animations.map((a) => a.name)).toEqual(['idle']);
    expect(pack.animations[0].channels.map((c) => c.path)).toEqual([
      'rotation',
      'rotation',
      'translation',
    ]);
  });

  it('decodes quantised positions, the QUATERNION and EXPONENTIAL filters and float times', async () => {
    const { json, decoded } = await throughTheEncoder();
    const views = (json.bufferViews ?? []).map(
      (view) => view.extensions?.EXT_meshopt_compression as { filter?: string } | undefined,
    );
    const filters = new Set(views.map((view) => view?.filter ?? 'NONE'));
    expect(filters).toContain('QUATERNION');
    expect(filters).toContain('EXPONENTIAL');
    const rotation = json.accessors!.find(
      (accessor) => accessor.type === 'VEC4' && accessor.componentType === 5122,
    );
    expect(rotation?.normalized).toBe(true);
    const position = json.accessors![json.meshes![0].primitives[0].attributes.POSITION];
    expect(position.componentType).toBe(5122);

    const plain = readDecodedPack(skinnedDocument());
    const [idle] = decoded.animations;
    expect(idle.channels[0].times).toHaveLength(31);
    idle.channels.forEach((channel, i) => {
      expect(Array.from(channel.times)).toEqual(Array.from(plain.animations[0].channels[i].times));
    });
    const unit = Math.max(
      ...Array.from({ length: 31 }, (_, k) =>
        Math.abs(Math.hypot(...idle.channels[0].values.subarray(k * 4, k * 4 + 4)) - 1),
      ),
    );
    expect(unit).toBeGreaterThan(0);
    expect(unit).toBeLessThan(5e-5);

    for (const t of [0, 0.1, 0.5, 0.95, 1]) {
      const error = maxMm(
        evaluatePose(decoded, 'idle', t).flatMap((m) => m.positions),
        evaluatePose(plain, 'idle', t).flatMap((m) => m.positions),
      );
      expect(error).toBeLessThan(0.5);
    }
  });

  // P55: gate 6 decides what occludes from the material's alpha mode and cutoff.
  it('reads the alpha mode and cutoff of every primitive material', () => {
    const doc = skinnedDocument();
    const [mesh] = doc.getRoot().listMeshes();
    const [base] = mesh.listPrimitives();
    base.setMaterial(doc.createMaterial('solid').setAlphaMode('OPAQUE'));
    const added: [string, 'MASK' | 'BLEND', number][] = [
      ['cut', 'MASK', 0.3],
      ['glass', 'BLEND', 0.5],
    ];
    for (const [name, mode, cutoff] of added) {
      mesh.addPrimitive(
        doc
          .createPrimitive()
          .setAttribute('POSITION', base.getAttribute('POSITION')!)
          .setAttribute('JOINTS_0', base.getAttribute('JOINTS_0')!)
          .setAttribute('WEIGHTS_0', base.getAttribute('WEIGHTS_0')!)
          .setIndices(base.getIndices())
          .setMaterial(doc.createMaterial(name).setAlphaMode(mode).setAlphaCutoff(cutoff)),
      );
    }
    const primitives = readDecodedPack(doc).meshes[0].primitives;
    expect(primitives.map((p) => [p.material, p.alphaMode, p.alphaCutoff])).toEqual([
      ['solid', 'OPAQUE', 0.5],
      ['cut', 'MASK', 0.3],
      ['glass', 'BLEND', 0.5],
    ]);
  });
});
