/**
 * Reads the pack a verify build just made and runs the band gates on it (pose, rim, free arc,
 * facing, visible fraction). Node only: the evidence is the decoded pack, no Blender and no browser.
 */
export async function verifyBand(_packFile: string): Promise<string[]> {
  throw new Error('not implemented');
}
