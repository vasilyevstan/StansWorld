import type { DecodedPack } from '../decodedPack';

/** The joints the lod1 eyes ride on (ruling L50, corrected by L58): an upper and a lower lid per eye. */
export const LOD1_LID_JOINTS = [
  'j22_lid_up_l',
  'j23_lid_lo_l',
  'j24_lid_up_r',
  'j25_lid_lo_r',
] as const;

/** Four lod1 eye patches of 3 x 3 vertices, one per lid joint (L57, L59); a different count is a question to the lid builder. */
export const LOD1_LID_PER_JOINT = 9;
export const LOD1_LID_VERTICES = LOD1_LID_JOINTS.length * LOD1_LID_PER_JOINT;

const LID_SET: ReadonlySet<string> = new Set(LOD1_LID_JOINTS);

/** A lod1 body mesh; a lod1 `eyelids` node cannot exist (detail nodes are lodH and lod0 only). */
export const isLod1Body = (name: string): boolean =>
  name.endsWith('_lod1') && !name.includes('eyelids');

const isDetailLid = (name: string): boolean =>
  name.includes('eyelids') && (name.endsWith('_lod0') || name.endsWith('_lodH'));

/** Vertices with weight > 0 on a lid joint, per primitive: how many in all and how many on each joint. */
function lidWeighted(pack: DecodedPack, mesh: DecodedPack['meshes'][number]) {
  const perJoint = new Map<string, number>(LOD1_LID_JOINTS.map((joint) => [joint, 0]));
  let vertices = 0;
  if (mesh.skin < 0) return { vertices, perJoint };
  const names = pack.skins[mesh.skin].joints.map((node) => pack.nodes[node].name);
  for (const primitive of mesh.primitives) {
    for (let v = 0; v < primitive.weights.length / 4; v++) {
      const hit = new Set<string>();
      for (let k = 0; k < 4; k++) {
        const joint = names[primitive.joints[v * 4 + k]];
        if (primitive.weights[v * 4 + k] > 0 && LID_SET.has(joint)) hit.add(joint);
      }
      if (hit.size > 0) vertices++;
      for (const joint of hit) perJoint.set(joint, perJoint.get(joint)! + 1);
    }
  }
  return { vertices, perJoint };
}

/**
 * The structural guard of gate 6 at lod1 (L59): the lod1 eye patches are faces of the head primitive, so
 * a lod1 skin holds all four lid joints, exactly the patch vertices carry lid weight (in all and on each
 * joint), and no other mesh does (the lodH and lod0 `eyelids` detail nodes excepted).
 */
export function checkLod1Lids(pack: DecodedPack): string[] {
  const out: string[] = [];
  const bodies = pack.meshes.filter((mesh) => isLod1Body(mesh.name) && mesh.skin >= 0);
  if (bodies.length === 0) return ['gate 6: no lod1 mesh in the pack'];
  for (const skin of new Set(bodies.map((mesh) => mesh.skin))) {
    const names = new Set(pack.skins[skin].joints.map((node) => pack.nodes[node].name));
    for (const joint of LOD1_LID_JOINTS)
      if (!names.has(joint)) out.push(`gate 6: the lod1 skin has no ${joint}`);
  }
  let total = 0;
  const perJoint = new Map<string, number>(LOD1_LID_JOINTS.map((joint) => [joint, 0]));
  for (const mesh of bodies) {
    const counted = lidWeighted(pack, mesh);
    total += counted.vertices;
    for (const [joint, n] of counted.perJoint) perJoint.set(joint, perJoint.get(joint)! + n);
  }
  if (total !== LOD1_LID_VERTICES)
    out.push(`gate 6: ${total} lid-weighted lod1 vertices, expected ${LOD1_LID_VERTICES}`);
  for (const joint of LOD1_LID_JOINTS)
    if (perJoint.get(joint) !== LOD1_LID_PER_JOINT)
      out.push(
        `gate 6: ${perJoint.get(joint)} on ${joint}, expected ${LOD1_LID_PER_JOINT} lod1 vertices`,
      );
  const stray = pack.meshes
    .filter((mesh) => !isLod1Body(mesh.name) && !isDetailLid(mesh.name))
    .filter((mesh) => lidWeighted(pack, mesh).vertices > 0)
    .map((mesh) => mesh.name);
  if (stray.length > 0)
    out.push(`gate 6: lid weight outside the lod1 body meshes: ${stray.join(', ')}`);
  return out;
}

/** Vertices of lod1 body meshes that carry lid weight, per primitive (the set of L59, for gate 7's measure (b)). */
export function lod1LidVertices(pack: DecodedPack): Map<string, Set<number>[]> {
  const result = new Map<string, Set<number>[]>();
  for (const mesh of pack.meshes) {
    if (!isLod1Body(mesh.name) || mesh.skin < 0) continue;
    const names = pack.skins[mesh.skin].joints.map((node) => pack.nodes[node].name);
    result.set(
      mesh.name,
      mesh.primitives.map((primitive) => {
        const set = new Set<number>();
        for (let v = 0; v < primitive.weights.length / 4; v++)
          for (let k = 0; k < 4; k++)
            if (primitive.weights[v * 4 + k] > 0 && LID_SET.has(names[primitive.joints[v * 4 + k]]))
              set.add(v);
        return set;
      }),
    );
  }
  return result;
}
