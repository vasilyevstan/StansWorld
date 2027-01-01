import { type Accessor, type Document, type Skin } from '@gltf-transform/core';
import { type LodBand, bandOfNode } from './lod';
import { type RigContract, lodJoints } from './gates/rig';

/**
 * Blender exports one skin with every joint in its own order. Rebuild one skin per LOD band from
 * the contract (by joint name) and rewrite each mesh's joint indices to match, so all parts of a
 * band share one skeleton that can be bound at runtime. Returns findings instead of throwing.
 */
export function remapSkins(doc: Document, contract: RigContract): string[] {
  const findings = new Set<string>();
  const root = doc.getRoot();
  const exported = root.listSkins();
  if (exported.length === 0) return [];
  if (exported.length > 1) return [`expected one exported skin, found ${exported.length}`];
  const bandSkins = new Map<LodBand, Skin>();
  // A joint accessor is rewritten once, for the band of the first node that uses it.
  const rewritten = new Map<Accessor, { band: LodBand; node: string }>();

  const skinForBand = (band: LodBand, source: Skin): Skin | null => {
    const existing = bandSkins.get(band);
    if (existing) return existing;
    const sourceIbm = source.getInverseBindMatrices();
    if (!sourceIbm) {
      findings.add(`${band}: the exported skin has no inverse bind matrices`);
      return null;
    }
    const sourceJoints = source.listJoints();
    const indexInSource = new Map(sourceJoints.map((joint, i) => [joint.getName(), i]));
    const keep = lodJoints(contract, band);
    const missing = keep.filter((name) => !indexInSource.has(name));
    if (missing.length > 0) {
      findings.add(`${band}: the exported skin lacks joints ${missing.join(', ')}`);
      return null;
    }
    const matrices = new Float32Array(keep.length * 16);
    const element = new Array<number>(16);
    const skin = doc.createSkin(`skin_${band}`);
    keep.forEach((name, i) => {
      const index = indexInSource.get(name)!;
      skin.addJoint(sourceJoints[index]);
      matrices.set(sourceIbm.getElement(index, element), i * 16);
    });
    skin.setInverseBindMatrices(
      doc.createAccessor(`ibm_${band}`).setType('MAT4').setArray(matrices),
    );
    bandSkins.set(band, skin);
    return skin;
  };

  for (const node of root.listNodes()) {
    const source = node.getSkin();
    const mesh = node.getMesh();
    if (!source || !mesh) continue;
    const band = bandOfNode(node.getName());
    if (!band) {
      findings.add(`skinned node "${node.getName()}" is not a LOD node`);
      continue;
    }
    const skin = skinForBand(band, source);
    if (!skin) continue;

    const sourceNames = source.listJoints().map((joint) => joint.getName());
    const newIndex = new Map(lodJoints(contract, band).map((name, i) => [name, i]));
    const weights = [0, 0, 0, 0];
    for (const primitive of mesh.listPrimitives()) {
      const joints = primitive.getAttribute('JOINTS_0');
      const weightAccessor = primitive.getAttribute('WEIGHTS_0');
      if (!joints || !weightAccessor) {
        findings.add(`"${node.getName()}" is skinned but a primitive has no JOINTS_0 or WEIGHTS_0`);
        continue;
      }
      const earlier = rewritten.get(joints);
      if (earlier) {
        if (earlier.band !== band) {
          findings.add(
            `"${node.getName()}" shares its joint data with "${earlier.node}" of another LOD band; each band needs its own mesh`,
          );
        }
        continue;
      }
      rewritten.set(joints, { band, node: node.getName() });
      const array = joints.getArray()!;
      for (let vertex = 0; vertex < joints.getCount(); vertex++) {
        weightAccessor.getElement(vertex, weights);
        for (let slot = 0; slot < 4; slot++) {
          const name = sourceNames[array[vertex * 4 + slot]];
          const target = newIndex.get(name);
          if (target !== undefined) array[vertex * 4 + slot] = target;
          else if (weights[slot] > 1e-6) {
            findings.add(
              `"${node.getName()}": weight on joint "${name}", which ${band} does not keep`,
            );
          } else array[vertex * 4 + slot] = 0;
        }
      }
    }
    node.setSkin(skin);
  }

  if (findings.size === 0) exported[0].dispose();
  return [...findings];
}
