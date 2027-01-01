import type { Document, Skin } from '@gltf-transform/core';
import {
  type GltfJson,
  type GltfPrimitive,
  findNodes,
  nodeName,
  nodesOf,
  parentMap,
} from '../gltfJson';
import { type LodBand, bandOfNode } from '../lod';

export interface RigJoint {
  name: string;
  /** Name of the parent joint; null for the root joint. */
  parent: string | null;
  /** Inverse bind matrix, 16 numbers in glTF (column-major) order. */
  ibm: number[];
}

/**
 * The frozen rig: stable joint ids (`jNN_name`, in this order), the shared bind pose and which
 * joints each LOD band keeps. Bands that are not listed keep every joint.
 */
export interface RigContract {
  version: 1;
  joints: RigJoint[];
  lods: Partial<Record<LodBand, string[]>>;
}

const IBM_TOLERANCE = 1e-4;
const WEIGHT_TOLERANCE = 1e-3;

export function lodJoints(contract: RigContract, band: LodBand): string[] {
  return contract.lods[band] ?? contract.joints.map((joint) => joint.name);
}

const round = (value: number) => Math.round(value * 1e6) / 1e6;

/** The contract an exported rig implies; the committed golden file starts from this. */
export function rigFromDocument(doc: Document, lods: RigContract['lods'] = {}): RigContract {
  const skins = doc.getRoot().listSkins();
  const skin = skins.reduce<Skin | null>(
    (best, candidate) =>
      !best || candidate.listJoints().length > best.listJoints().length ? candidate : best,
    null,
  );
  if (!skin) throw new Error('the document has no skin');
  const joints = skin.listJoints();
  const names = new Set(joints.map((joint) => joint.getName()));
  const ibms = skin.getInverseBindMatrices();
  const byId = (a: RigJoint, b: RigJoint) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return {
    version: 1,
    lods,
    joints: joints
      .map((joint, index): RigJoint => {
        const parent = joint.getParentNode()?.getName() ?? null;
        return {
          name: joint.getName(),
          parent: parent !== null && names.has(parent) ? parent : null,
          ibm: (ibms?.getElement(index, new Array<number>(16)) ?? []).map(round),
        };
      })
      .sort(byId),
  };
}

const UNSIGNED_BYTE = 5121;
const UNSIGNED_SHORT = 5123;
const FLOAT = 5126;

/**
 * What the joints and the weights of one primitive are stored as, and that there is one of each
 * per position. An accessor that does not exist is left to the shape gate.
 */
function influenceFindings(json: GltfJson, primitive: GltfPrimitive): string[] {
  const accessors = json.accessors ?? [];
  const at = (attribute: string) => {
    const index = primitive.attributes[attribute];
    return index === undefined ? undefined : accessors[index];
  };
  const positions = at('POSITION')?.count;
  const findings: string[] = [];
  const joints = at('JOINTS_0');
  const weights = at('WEIGHTS_0');
  if (joints) {
    const indexType =
      joints.componentType === UNSIGNED_BYTE || joints.componentType === UNSIGNED_SHORT;
    if (joints.type !== 'VEC4' || !indexType || joints.normalized === true) {
      findings.push('JOINTS_0 must be VEC4 of unsigned bytes or shorts, not normalised');
    }
    if (positions !== undefined && joints.count !== positions) {
      findings.push(`JOINTS_0 has ${joints.count} elements for ${positions} positions`);
    }
  }
  if (weights) {
    const integers =
      weights.componentType === UNSIGNED_BYTE || weights.componentType === UNSIGNED_SHORT;
    const weightType = weights.componentType === FLOAT || (integers && weights.normalized === true);
    if (weights.type !== 'VEC4' || !weightType) {
      findings.push('WEIGHTS_0 must be VEC4 of floats or normalised unsigned bytes or shorts');
    }
    if (positions !== undefined && weights.count !== positions) {
      findings.push(`WEIGHTS_0 has ${weights.count} elements for ${positions} positions`);
    }
  }
  return findings;
}

/**
 * G5 on glTF JSON (build time and committed files): the joints exist once with the contract's
 * hierarchy, every LOD mesh is skinned with exactly its band's joints in contract order and at
 * most four influences, the joints and weights are stored as the runtime reads them, no mesh is
 * shared between bands, and every animation track is aimed at a rig joint.
 */
export function checkRigStructure(json: GltfJson, contract: RigContract): string[] {
  const findings = new Set<string>();
  const jointNames = new Set(contract.joints.map((joint) => joint.name));
  const parents = parentMap(json);

  for (const joint of contract.joints) {
    const found = findNodes(json, joint.name);
    if (found.length !== 1) {
      findings.add(`rig joint "${joint.name}" found ${found.length} times, expected once`);
      continue;
    }
    const parentIndex = parents.get(found[0]);
    const parent = parentIndex === undefined ? null : nodeName(json, parentIndex);
    const parentJoint = parent !== null && jointNames.has(parent) ? parent : null;
    if (parentJoint !== joint.parent) {
      findings.add(
        `rig joint "${joint.name}" has parent "${parentJoint}", expected "${joint.parent}"`,
      );
    }
  }

  const meshUsers = new Map<number, { name: string; band: LodBand }[]>();
  nodesOf(json).forEach((node) => {
    const name = node.name ?? '';
    const band = bandOfNode(name);
    if (node.skin === undefined) {
      if (band && node.mesh !== undefined)
        findings.add(`"${name}" holds a LOD mesh but is not skinned`);
      return;
    }
    if (!band) {
      findings.add(`skinned node "${node.name}" is not a LOD node`);
      return;
    }
    const actual = (json.skins?.[node.skin]?.joints ?? []).map((index) => nodeName(json, index));
    if (actual.join() !== lodJoints(contract, band).join()) {
      findings.add(
        `"${node.name}": skin joints differ from the ${band} joints of the rig contract`,
      );
    }
    if (node.mesh === undefined) return;
    meshUsers.set(node.mesh, [...(meshUsers.get(node.mesh) ?? []), { name, band }]);
    for (const primitive of json.meshes?.[node.mesh]?.primitives ?? []) {
      const attributes = Object.keys(primitive.attributes);
      if (!attributes.includes('JOINTS_0') || !attributes.includes('WEIGHTS_0')) {
        findings.add(`"${name}" is skinned but a primitive has no JOINTS_0 or WEIGHTS_0`);
      }
      if (attributes.some((attribute) => /^(JOINTS|WEIGHTS)_[1-9]/.test(attribute))) {
        findings.add(`"${name}" has more than four influences per vertex`);
      }
      for (const message of influenceFindings(json, primitive))
        findings.add(`"${name}": ${message}`);
    }
  });
  // Joint indices are rewritten per band, so two bands cannot share the data that holds them.
  for (const users of meshUsers.values()) {
    const other = users.find((user) => user.band !== users[0].band);
    if (other) findings.add(`"${users[0].name}" and "${other.name}" share a mesh across LOD bands`);
  }

  for (const [index, animation] of (json.animations ?? []).entries()) {
    for (const channel of animation.channels) {
      const target = channel.target.node;
      const name = target === undefined ? 'nothing' : nodeName(json, target);
      if (!jointNames.has(name)) {
        findings.add(`animation ${index} has a track aimed at "${name}", which is not a rig joint`);
      }
    }
  }
  return [...findings];
}

/**
 * G5 on decoded data, before compression rewrites the bind matrices: the exported skin matches
 * the frozen bind pose, and every vertex has at most four normalised influences.
 */
export function checkRigData(doc: Document, contract: RigContract): string[] {
  const findings: string[] = [];
  const byName = new Map(contract.joints.map((joint) => [joint.name, joint]));

  for (const skin of doc.getRoot().listSkins()) {
    const ibms = skin.getInverseBindMatrices();
    const seen = new Set<string>();
    skin.listJoints().forEach((joint, index) => {
      const name = joint.getName();
      seen.add(name);
      const expected = byName.get(name);
      if (!expected) {
        findings.push(`skin joint "${name}" is not in the rig contract`);
        return;
      }
      const actual = ibms?.getElement(index, new Array<number>(16)) ?? [];
      if (actual.some((value, i) => Math.abs(value - expected.ibm[i]) > IBM_TOLERANCE)) {
        findings.push(`joint "${name}": inverse bind matrix differs from the rig contract`);
      }
    });
    for (const joint of contract.joints) {
      if (!seen.has(joint.name))
        findings.push(`rig joint "${joint.name}" is missing from the skin`);
    }
  }

  const weights = [0, 0, 0, 0];
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      if (primitive.getAttribute('JOINTS_1') || primitive.getAttribute('WEIGHTS_1')) {
        findings.push(`mesh "${mesh.getName()}" has more than four influences per vertex`);
      }
      const accessor = primitive.getAttribute('WEIGHTS_0');
      if (!accessor) continue;
      let bad = 0;
      let worst = 0;
      for (let vertex = 0; vertex < accessor.getCount(); vertex++) {
        accessor.getElement(vertex, weights);
        const error = Math.abs(weights[0] + weights[1] + weights[2] + weights[3] - 1);
        if (error > WEIGHT_TOLERANCE) {
          bad++;
          worst = Math.max(worst, error);
        }
      }
      if (bad > 0) {
        findings.push(
          `mesh "${mesh.getName()}": ${bad} of ${accessor.getCount()} vertices have weights that do ` +
            `not sum to 1 (off by up to ${worst.toFixed(3)})`,
        );
      }
    }
  }
  return findings;
}
