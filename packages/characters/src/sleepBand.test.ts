import { beforeAll, describe, expect, it } from 'vitest';
import { loadCatalog } from './catalog';
import {
  SLEEP_BAND_SPECS,
  SLEEP_BAND_TEXT,
  bandGeometry,
  glyphMask,
  nightFromSun,
  type BandSpec,
  type GlyphMask,
} from './sleepBand';

const spec = SLEEP_BAND_SPECS[1];
const lengthM = (s: BandSpec) =>
  SLEEP_BAND_TEXT.length * s.cellWidthM + (SLEEP_BAND_TEXT.length - 1) * s.gapM + 2 * s.padM;
const deg = (rad: number) => (rad * 180) / Math.PI;

describe('the spec table', () => {
  it('has one entry per headwear that declares a band, keyed by its id', () => {
    const headwear = loadCatalog().items.headwear;
    for (const [key, value] of Object.entries(SLEEP_BAND_SPECS)) {
      expect(headwear[Number(key)]?.sleepBand, `headwear ${key}`).toBe(true);
      expect(value.headwearId).toBe(Number(key));
      expect(value.copies.length).toBeGreaterThan(0);
    }
    expect(Object.keys(SLEEP_BAND_SPECS)).toEqual(['1']);
  });

  it('asks for letters 68 mm tall, within 2 mm', () => {
    expect(Math.abs(spec.letterHeightM - 0.068)).toBeLessThanOrEqual(0.002);
    expect(spec.letterHeightM + (2 * spec.strokeM) / 2).toBeLessThan(spec.yMaxM - spec.yMinM);
  });
});

describe('bandGeometry', () => {
  const setup = () => {
    const mesh = bandGeometry(spec, 0);
    return { mesh, vertices: mesh.positions.length / 3 };
  };

  it('lies on the strip radius between the two lips, and every index is a vertex', () => {
    const { mesh, vertices } = setup();
    for (let i = 0; i < vertices; i++) {
      const [x, y, z] = [
        mesh.positions[3 * i],
        mesh.positions[3 * i + 1],
        mesh.positions[3 * i + 2],
      ];
      expect(Math.hypot(x, z)).toBeCloseTo(spec.radiusM, 5);
      expect(y).toBeGreaterThanOrEqual(spec.yMinM - 1e-6);
      expect(y).toBeLessThanOrEqual(spec.yMaxM + 1e-6);
    }
    expect(Math.max(...mesh.indices)).toBe(vertices - 1);
    expect(mesh.indices.length % 3).toBe(0);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    expect(mesh.uvs.length).toBe(vertices * 2);
  });

  it('covers the copy plus at most 4 mm of padding at each end, centred on the copy', () => {
    const { mesh } = setup();
    const arc = mesh.endDeg - mesh.startDeg;
    expect((mesh.startDeg + mesh.endDeg) / 2).toBeCloseTo(spec.copies[0].centreDeg, 6);
    expect(arc).toBeCloseTo(deg(lengthM(spec) / spec.radiusM), 3);
    expect(spec.padM).toBeLessThanOrEqual(0.004);
  });

  it('faces outward: normals are radial and every triangle winds counter-clockwise from outside', () => {
    const { mesh, vertices } = setup();
    for (let i = 0; i < vertices; i++) {
      const x = mesh.positions[3 * i];
      const z = mesh.positions[3 * i + 2];
      expect(mesh.normals[3 * i]).toBeCloseTo(x / spec.radiusM, 5);
      expect(mesh.normals[3 * i + 1]).toBeCloseTo(0, 6);
      expect(mesh.normals[3 * i + 2]).toBeCloseTo(z / spec.radiusM, 5);
    }
    for (let t = 0; t < mesh.indices.length; t += 3) {
      const p = [0, 1, 2].map((k) => [
        ...mesh.positions.slice(3 * mesh.indices[t + k], 3 * mesh.indices[t + k] + 3),
      ]);
      const e1 = p[1].map((v, i) => v - p[0][i]);
      const e2 = p[2].map((v, i) => v - p[0][i]);
      const n = [
        e1[1] * e2[2] - e1[2] * e2[1],
        e1[2] * e2[0] - e1[0] * e2[2],
        e1[0] * e2[1] - e1[1] * e2[0],
      ];
      const radial = [p[0][0] + p[1][0] + p[2][0], 0, p[0][2] + p[1][2] + p[2][2]];
      expect(n[0] * radial[0] + n[2] * radial[2]).toBeGreaterThan(0);
    }
  });

  it('reads left to right for a viewer outside with the head upright, and bottom to top', () => {
    const { mesh, vertices } = setup();
    // A viewer at the surface, looking in, has right = up x outward.
    const first = 0;
    const last = vertices - 1;
    const rows = mesh.uvs;
    let a = first;
    let b = last;
    for (let i = 0; i < vertices; i++) {
      if (rows[2 * i] < rows[2 * a]) a = i;
      if (rows[2 * i] > rows[2 * b]) b = i;
    }
    const d = [0, 1, 2].map((k) => mesh.positions[3 * b + k] - mesh.positions[3 * a + k]);
    const n = [mesh.normals[3 * a], 0, mesh.normals[3 * a + 2]];
    const right = [n[2], 0, -n[0]]; // (0,1,0) x n
    expect(d[0] * right[0] + d[2] * right[2]).toBeGreaterThan(0);
    for (let i = 0; i < vertices; i++) {
      expect(mesh.uvs[2 * i + 1]).toBeCloseTo(
        (mesh.positions[3 * i + 1] - spec.yMinM) / (spec.yMaxM - spec.yMinM),
        5,
      );
    }
    expect(Math.min(...rows.filter((_, i) => i % 2 === 0))).toBeCloseTo(0, 6);
    expect(Math.max(...rows.filter((_, i) => i % 2 === 0))).toBeCloseTo(1, 6);
  });

  it('puts the copy where the spec says, and refuses an index that is not a copy', () => {
    const other = bandGeometry({ ...spec, copies: [{ centreDeg: 90 }, { centreDeg: 201 }] }, 1);
    expect((other.startDeg + other.endDeg) / 2).toBeCloseTo(201, 6);
    expect(() => bandGeometry(spec, 1)).toThrow(RangeError);
  });

  it('steps at most 3 degrees between columns, so the flat quads stay within 0.2 mm of the rim', () => {
    const { positions } = bandGeometry(spec, 0);
    const columns = positions.length / 6 - 1;
    for (let i = 0; i < columns; i++) {
      const a = Math.atan2(positions[i * 6], positions[i * 6 + 2]);
      const b = Math.atan2(positions[(i + 1) * 6], positions[(i + 1) * 6 + 2]);
      expect(((deg(b - a) % 360) + 360) % 360).toBeLessThanOrEqual(3);
    }
  });
});

describe('glyphMask', () => {
  let mask: GlyphMask;
  beforeAll(() => {
    mask = glyphMask(spec);
  });
  const at = (xMm: number, yMm: number) => mask.data[yMm * mask.width + xMm] / 255;
  const cellX = (i: number) => Math.round((spec.padM + i * (spec.cellWidthM + spec.gapM)) * 1000);

  it('is one texel per millimetre of the strip', () => {
    expect(mask.width).toBe(Math.round(lengthM(spec) * 1000));
    expect(mask.height).toBe(Math.round((spec.yMaxM - spec.yMinM) * 1000));
    expect(mask.data.length).toBe(mask.width * mask.height);
  });

  it('is the same letters on every machine: a pinned digest, and no ink in the padding', () => {
    let hash = 0x811c9dc5;
    for (const byte of mask.data) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    expect(hash.toString(16)).toBe('c3eb2782');
    for (let y = 0; y < mask.height; y++) {
      for (let x = 0; x < Math.floor(spec.padM * 1000); x++) expect(at(x, y)).toBe(0);
    }
  });

  it('puts ink over the letter height and none above or below it', () => {
    const rows: number[] = [];
    for (let y = 0; y < mask.height; y++) {
      let any = false;
      for (let x = 0; x < mask.width; x++) any ||= mask.data[y * mask.width + x] > 127;
      if (any) rows.push(y);
    }
    expect(rows[rows.length - 1] - rows[0] + 1).toBeGreaterThanOrEqual(66);
    expect(rows[rows.length - 1] - rows[0] + 1).toBeLessThanOrEqual(70);
    expect((rows[0] + rows[rows.length - 1]) / 2).toBeCloseTo((mask.height - 1) / 2, 0);
  });

  it('draws eight cells with ink, and leaves the gaps between them empty', () => {
    for (let i = 0; i < 8; i++) {
      let ink = 0;
      for (let y = 0; y < mask.height; y++)
        for (let x = cellX(i); x < cellX(i) + 37; x++)
          ink += mask.data[y * mask.width + x] > 127 ? 1 : 0;
      expect(ink, `cell ${i}`).toBeGreaterThan(150);
      if (i < 7) for (let y = 0; y < mask.height; y++) expect(at(cellX(i) + 38, y)).toBe(0);
    }
  });

  it('reads S L E E P I N G, unmirrored: the L has its stem on the left and its foot at the bottom', () => {
    const x0 = cellX(1);
    const bottom = Math.round((mask.height - 68) / 2) + 2;
    const top = mask.height - bottom - 1;
    expect(at(x0 + 3, (bottom + top) >> 1)).toBeGreaterThan(0.9);
    expect(at(x0 + 34, (bottom + top) >> 1)).toBe(0);
    expect(at(x0 + 34, top)).toBe(0);
    expect(at(x0 + 30, bottom + 2)).toBeGreaterThan(0.9);
    // The two Es are alike and differ from the I between them and the P.
    const cell = (i: number) => {
      const out: number[] = [];
      for (let y = 0; y < mask.height; y++)
        for (let x = 0; x < 37; x++) out.push(mask.data[y * mask.width + cellX(i) + x]);
      return out.join(',');
    };
    expect(cell(2)).toBe(cell(3));
    expect(cell(3)).not.toBe(cell(4));
    expect(cell(5)).not.toBe(cell(2));
    expect(new Set([0, 1, 2, 4, 5, 6, 7].map(cell)).size).toBe(7);
  });

  it('is the same bytes every time', () => {
    expect(glyphMask(spec).data).toEqual(mask.data);
  });
});

describe('nightFromSun', () => {
  it('is day above 4 degrees, full night below -6, and rises monotonically between', () => {
    expect(nightFromSun(45)).toBe(0);
    expect(nightFromSun(4)).toBe(0);
    expect(nightFromSun(-6)).toBe(1);
    expect(nightFromSun(-40)).toBe(1);
    let last = 0;
    for (let e = 4; e >= -6; e -= 0.5) {
      const n = nightFromSun(e);
      expect(n).toBeGreaterThanOrEqual(last);
      last = n;
    }
    expect(nightFromSun(2)).toBeCloseTo(0.104, 6);
    expect(nightFromSun(-1)).toBeGreaterThan(0.1);
    expect(nightFromSun(-1)).toBeLessThan(0.9);
  });
});
