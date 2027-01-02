import type { DecodedPack } from '../decodedPack';

/** The joints the lod1 eyes ride on (ruling L50 to L56): an upper and a lower lid per eye. */
export const LOD1_LID_JOINTS = [
  'j22_lid_up_l',
  'j23_lid_lo_l',
  'j24_lid_up_r',
  'j25_lid_lo_r',
] as const;

const isLod1Lids = (name: string): boolean => name.includes('eyelids') && name.endsWith('_lod1');

/**
 * The structural guard of gate 6 at lod1: the lod1 skin holds all four lid joints and the lod1
 * `eyelids` primitives put weight on each, so a lod1 rig that drops a lid joint cannot leave the eye open in sleep.
 */
export function checkLod1Lids(pack: DecodedPack): string[] {
  const out: string[] = [];
  const lids = pack.meshes.filter((mesh) => isLod1Lids(mesh.name));
  if (lids.length === 0) return ['gate 6: no lod1 eyelids mesh in the pack'];
  const skins = new Set(
    pack.meshes
      .filter((mesh) => mesh.name.endsWith('_lod1') && mesh.skin >= 0)
      .map((mesh) => mesh.skin),
  );
  for (const skin of skins) {
    const names = new Set(pack.skins[skin].joints.map((node) => pack.nodes[node].name));
    for (const joint of LOD1_LID_JOINTS)
      if (!names.has(joint)) out.push(`gate 6: the lod1 skin has no ${joint}`);
  }
  const carried = new Set<string>();
  for (const mesh of lids) {
    if (mesh.skin < 0) continue;
    const names = pack.skins[mesh.skin].joints.map((node) => pack.nodes[node].name);
    for (const primitive of mesh.primitives) {
      primitive.weights.forEach((weight, i) => {
        if (weight > 0) carried.add(names[primitive.joints[i]]);
      });
    }
  }
  for (const joint of LOD1_LID_JOINTS)
    if (!carried.has(joint)) out.push(`gate 6: the lod1 eyelids have no weight on ${joint}`);
  return out;
}
