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
    padM: 0.002,
    // The back arc of the lying head, between the backpack antenna (about 158 degrees) and the
    // nearest lamp (about 274 degrees), 5 degrees clear of each; see docs/CHARACTERS.md.
    copies: [{ centreDeg: 216 }],
    backing: '#2f6fbd',
    ink: '#c9d2d9',
  },
};

const LETTERS = SLEEP_BAND_TEXT.length;
const DEG = 180 / Math.PI;
// One column of the strip every 3 degrees of arc, so the flat quads stay within 0.2 mm of the round rim.
const COLUMN_DEG = 3;

// The length of one copy along the rim, padding included.
export function bandLengthM(spec: BandSpec): number {
  return LETTERS * spec.cellWidthM + (LETTERS - 1) * spec.gapM + 2 * spec.padM;
}

// A ring segment on the strip radius: u runs along the text, with the arc in the direction a viewer
// outside the head, head upright, reads left to right; v runs up the head. The triangles wind
// counter-clockwise seen from outside, so the strip is drawn on its front side only.
export function bandGeometry(spec: BandSpec, copy: number): BandMesh {
  const placed = spec.copies[copy];
  if (!placed) throw new RangeError(`the band has no copy ${copy}`);
  const arcDeg = (bandLengthM(spec) / spec.radiusM) * DEG;
  const startDeg = placed.centreDeg - arcDeg / 2;
  const columns = Math.ceil(arcDeg / COLUMN_DEG);
  const positions = new Float32Array((columns + 1) * 2 * 3);
  const normals = new Float32Array(positions.length);
  const uvs = new Float32Array((columns + 1) * 2 * 2);
  const indices = new Uint16Array(columns * 6);
  for (let i = 0; i <= columns; i++) {
    const u = i / columns;
    const angle = ((startDeg + arcDeg * u) / DEG) as number;
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    for (let row = 0; row < 2; row++) {
      const vertex = i * 2 + row;
      positions.set(
        [spec.radiusM * sin, row === 0 ? spec.yMinM : spec.yMaxM, spec.radiusM * cos],
        vertex * 3,
      );
      normals.set([sin, 0, cos], vertex * 3);
      uvs.set([u, row], vertex * 2);
    }
  }
  for (let i = 0; i < columns; i++) {
    const bottom = i * 2;
    const top = bottom + 1;
    const nextBottom = bottom + 2;
    const nextTop = bottom + 3;
    indices.set([bottom, nextBottom, top, top, nextBottom, nextTop], i * 6);
  }
  return { positions, normals, uvs, indices, startDeg, endDeg: startDeg + arcDeg };
}

type Point = readonly [number, number];

// Stroke skeletons on a unit cell, x to the right and y up; the strokes are drawn a stroke wide.
const GLYPHS: Readonly<Record<string, readonly (readonly Point[])[]>> = {
  S: [
    [
      [1, 1],
      [0, 1],
      [0, 0.5],
      [1, 0.5],
      [1, 0],
      [0, 0],
    ],
  ],
  L: [
    [
      [0, 1],
      [0, 0],
      [1, 0],
    ],
  ],
  E: [
    [
      [1, 1],
      [0, 1],
      [0, 0],
      [1, 0],
    ],
    [
      [0, 0.5],
      [0.8, 0.5],
    ],
  ],
  P: [
    [
      [0, 0],
      [0, 1],
      [1, 1],
      [1, 0.5],
      [0, 0.5],
    ],
  ],
  I: [
    [
      [0.5, 1],
      [0.5, 0],
    ],
    [
      [0.1, 1],
      [0.9, 1],
    ],
    [
      [0.1, 0],
      [0.9, 0],
    ],
  ],
  N: [
    [
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ],
  ],
  G: [
    [
      [1, 1],
      [0, 1],
      [0, 0],
      [1, 0],
      [1, 0.45],
      [0.55, 0.45],
    ],
  ],
};

const segmentDistance = (px: number, py: number, a: Point, b: Point): number => {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const length2 = dx * dx + dy * dy;
  const t =
    length2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / length2));
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
};

// The letters as coverage, one texel per millimetre of the strip. Pure and the same on every machine:
// there is no font, no canvas and no system call in it.
export function glyphMask(spec: BandSpec): GlyphMask {
  const mm = (metres: number) => metres * 1000;
  const width = Math.round(mm(bandLengthM(spec)));
  const height = Math.round(mm(spec.yMaxM - spec.yMinM));
  const data = new Uint8Array(width * height);
  const half = mm(spec.strokeM) / 2;
  const cell = mm(spec.cellWidthM);
  const letter = mm(spec.letterHeightM);
  const bottom = (height - letter) / 2;
  for (let i = 0; i < LETTERS; i++) {
    const strokes = GLYPHS[SLEEP_BAND_TEXT[i]];
    const left = mm(spec.padM) + i * (cell + mm(spec.gapM));
    // Skeletons go to millimetres of the strip, inset by half a stroke so the ink stays in the cell.
    const placed = strokes.map((line) =>
      line.map((p): Point => [
        left + half + p[0] * (cell - 2 * half),
        bottom + half + p[1] * (letter - 2 * half),
      ]),
    );
    const x0 = Math.max(0, Math.floor(left) - 1);
    const x1 = Math.min(width, Math.ceil(left + cell) + 1);
    for (let y = 0; y < height; y++) {
      for (let x = x0; x < x1; x++) {
        let d = Number.POSITIVE_INFINITY;
        for (const line of placed)
          for (let s = 0; s + 1 < line.length; s++)
            d = Math.min(d, segmentDistance(x + 0.5, y + 0.5, line[s], line[s + 1]));
        const coverage = Math.max(0, Math.min(1, 0.5 + half - d));
        data[y * width + x] = Math.round(coverage * 255);
      }
    }
  }
  return { width, height, data };
}

// The sun's elevation to the strip's night level: 0 from 4 degrees up, 1 from 6 degrees below the
// horizon (the end of civil twilight), a smooth ramp between.
export function nightFromSun(elevationDeg: number): number {
  const t = Math.max(0, Math.min(1, (4 - elevationDeg) / 10));
  return t * t * (3 - 2 * t);
}
