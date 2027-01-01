import { LOD_BANDS, type LodBand } from '../lod';
import type { RigContract, RigJoint } from './rig';

export class RigContractError extends Error {
  override name = 'RigContractError';
}

const JOINT_NAME = /^j\d{2}_[a-z0-9_]+$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function fail(message: string): never {
  throw new RigContractError(message);
}

/**
 * Strict read of the frozen rig file. Joints are in stable id order (`jNN_name`, ascending) with
 * parents before children; each LOD band lists the joints it keeps in that same order.
 */
export function parseRigContract(value: unknown): RigContract {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !Array.isArray(value.joints) ||
    value.joints.length === 0
  ) {
    return fail('a rig contract is {"version": 1, "joints": [...], "lods": {...}}');
  }
  const joints: RigJoint[] = [];
  value.joints.forEach((raw: unknown, index: number) => {
    if (!isRecord(raw)) return fail(`joint ${index} must be an object`);
    const { name, parent, ibm } = raw;
    if (typeof name !== 'string' || !JOINT_NAME.test(name)) {
      return fail(`joint ${index}: the name must look like j00_root`);
    }
    if (joints.some((joint) => joint.name === name)) return fail(`joint "${name}" is listed twice`);
    if (joints.length > 0 && name <= joints[joints.length - 1].name) {
      return fail(`joint "${name}" is not in ascending id order`);
    }
    if (index === 0) {
      if (parent !== null) return fail(`joint "${name}" is the root and must have parent null`);
    } else if (typeof parent !== 'string' || !joints.some((joint) => joint.name === parent)) {
      return fail(`joint "${name}": the parent must be an earlier joint`);
    }
    if (
      !Array.isArray(ibm) ||
      ibm.length !== 16 ||
      ibm.some((entry) => typeof entry !== 'number' || !Number.isFinite(entry))
    ) {
      return fail(`joint "${name}": ibm must be 16 numbers`);
    }
    joints.push({ name, parent: parent as string | null, ibm: ibm as number[] });
  });

  const lods: RigContract['lods'] = {};
  const rawLods = value.lods ?? {};
  if (!isRecord(rawLods)) return fail('lods must be an object');
  for (const [band, list] of Object.entries(rawLods)) {
    if (!(LOD_BANDS as readonly string[]).includes(band))
      return fail(`"${band}" is not a LOD band`);
    if (!Array.isArray(list) || list.some((name) => typeof name !== 'string')) {
      return fail(`${band}: must be a list of joint names`);
    }
    const positions = (list as string[]).map((name) =>
      joints.findIndex((joint) => joint.name === name),
    );
    if (positions.includes(-1)) return fail(`${band}: lists a joint that the rig does not have`);
    if (positions.some((position, i) => i > 0 && position <= positions[i - 1])) {
      return fail(`${band}: joints must be unique and in the rig's order`);
    }
    if (positions[0] !== 0) return fail(`${band}: must keep the root joint`);
    lods[band as LodBand] = list as string[];
  }
  return { version: 1, joints, lods };
}
