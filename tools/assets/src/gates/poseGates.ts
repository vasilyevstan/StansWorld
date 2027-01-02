import type { Document } from '@gltf-transform/core';
import { readDecodedPack } from '../decodedPack';
import { NEEDS_DECODED_PACK, checkClipStructure } from './clips';

/**
 * Every gate of the sleep slice that judges the decoded pack, for the target's `extra` hook. A
 * call with no decoded pack is a finding and never a skip: a gate that cannot see the pack cannot vouch for it.
 */
export function checkPoseGates(decoded: Document | undefined): string[] {
  if (!decoded) return [NEEDS_DECODED_PACK];
  const pack = readDecodedPack(decoded);
  return [...checkClipStructure(pack)];
}
