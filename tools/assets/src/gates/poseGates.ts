import type { Document } from '@gltf-transform/core';
import { readDecodedPack } from '../decodedPack';
import { NEEDS_DECODED_PACK, checkClipStructure } from './clips';
import { checkLod1Lids } from './poseGuard';
import { checkEyes } from './poseEyeGate';
import { checkPoseMotion, hasAllClips } from './poseMotion';
import { checkSurfaceTransfer } from './poseTransfer';

/**
 * Every gate of the sleep slice that judges the decoded pack, for the target's `extra` hook. A
 * call with no decoded pack is a finding and never a skip: a gate that cannot see the pack cannot vouch for it.
 * The motion gates pose the clips, so they run once the clip structure holds; until then its findings stand.
 */
export function checkPoseGates(decoded: Document | undefined): string[] {
  if (!decoded) return [NEEDS_DECODED_PACK];
  const pack = readDecodedPack(decoded);
  const structure = checkClipStructure(pack);
  if (structure.length > 0 || !hasAllClips(pack)) return structure;
  return [
    ...checkPoseMotion(pack),
    ...checkSurfaceTransfer(pack),
    ...checkLod1Lids(pack),
    ...checkEyes(pack),
  ];
}
