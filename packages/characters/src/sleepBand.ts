// The "SLEEPING" band a sleeping cosmonaut wears on the rim of its dome: what is on it and where.
// Pure: typed arrays in and out, no three.js, so the runtime layer, the asset gates and the
// tests read one description.

export const SLEEP_BAND_TEXT = 'SLEEPING';
// The joint the band follows.
export const SLEEP_BAND_JOINT = 'j05_head';

// One copy of the text, by where its middle sits round the rim: degrees from the face (+z of the
// pack), toward the head's right (+x of the pack); 180 is the back of the head.
export interface BandCopy {
  centreDeg: number;
}

export interface BandSpec {
  headwearId: number;
  // Every length is in metres, in the pack's bind pose (y up, the rim's axis is y at x = z = 0).
  radiusM: number;
  yMinM: number;
  yMaxM: number;
  letterHeightM: number;
  cellWidthM: number;
  gapM: number;
  strokeM: number;
  padM: number;
  copies: readonly BandCopy[];
  // Existing cosmonaut palette (assets/blender/lib/atlas.py): the suit trim and the pack trim.
  backing: string;
  ink: string;
}

export interface BandMesh {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array;
  // The arc the strip covers, degrees from the face.
  startDeg: number;
  endDeg: number;
}

export interface GlyphMask {
  width: number;
  height: number;
  // 8-bit coverage, row 0 is the bottom of the strip.
  data: Uint8Array;
}

// Headwear id (packages/characters/catalog.json) to its band. Only headwear with `sleepBand: true`.
export const SLEEP_BAND_SPECS: Readonly<Record<number, BandSpec>> = {
  1: {
    headwearId: 1,
    radiusM: 0.19,
    yMinM: 0.758,
    yMaxM: 0.837,
    letterHeightM: 0.068,
    cellWidthM: 0.037,
    gapM: 0.007,
    strokeM: 0.01,
    padM: 0.004,
    copies: [{ centreDeg: 201 }],
    backing: '#2f6fbd',
    ink: '#c9d2d9',
  },
};

export function bandGeometry(_spec: BandSpec, _copy: number): BandMesh {
  throw new Error('not implemented');
}

export function glyphMask(_spec: BandSpec): GlyphMask {
  throw new Error('not implemented');
}

export function nightFromSun(_elevationDeg: number): number {
  throw new Error('not implemented');
}
