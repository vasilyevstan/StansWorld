import { readDecodedPack } from './decodedPack';
import { checkBandGates } from './gates/band';
import { createIO } from './loader';

/**
 * Reads the pack a verify build just made and runs the band gates on it (pose, rim, free arc,
 * facing, visible fraction). Node only: the evidence is the decoded pack, no Blender and no browser.
 */
export async function verifyBand(packFile: string): Promise<string[]> {
  const pack = readDecodedPack(await (await createIO()).read(packFile));
  return checkBandGates(pack);
}
