import { WORLD_SIZE_M } from '@stansworld/protocol';
import { WorldError } from './errors';

export const TERRAIN_SIZE = 513;
export const TERRAIN_SPACING_M = 2;
export const TERRAIN_HEADER_BYTES = 16;
export const TERRAIN_BYTES = TERRAIN_HEADER_BYTES + 2 * TERRAIN_SIZE * TERRAIN_SIZE;
export const DECKS_HEADER_BYTES = 8;
export const DECK_BYTES = 24;
export const NAV_SIZE = 512;
export const NAV_CELL_M = 2;
export const NAV_BYTES = NAV_SIZE * NAV_SIZE;
export const MAX_ABS_Y = 4096;
export const MAX_ABS_YAW = 7;

export const Nav = { walkable: 0, wade: 1, blocked: 2 } as const;

export interface TerrainData {
  width: number;
  height: number;
  minY: number;
  maxY: number;
  // Row-major: index = z * width + x.
  samples: Uint16Array;
}

// An oriented rectangle. Local axes: x = (cos yaw, sin yaw), z = (-sin yaw, cos yaw) in world (x, z).
export interface Deck {
  centreX: number;
  centreZ: number;
  halfX: number;
  halfZ: number;
  yaw: number;
  topY: number;
}

const TERRAIN_MAGIC = [0x53, 0x57, 0x54, 0x31]; // 'SWT1'
const DECKS_MAGIC = [0x53, 0x57, 0x44, 0x31]; // 'SWD1'

function bad(detail: string): never {
  throw new WorldError('bad_value', detail);
}

function view(bytes: unknown, what: string): DataView {
  if (!(bytes instanceof Uint8Array)) throw new WorldError('bad_argument', `${what} is not bytes`);
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function checkMagic(dv: DataView, magic: number[], what: string): void {
  for (let i = 0; i < 4; i++) {
    if (dv.getUint8(i) !== magic[i]) throw new WorldError('bad_magic', `${what} magic or version`);
  }
}

function checkLength(actual: number, expected: number, what: string): void {
  if (actual !== expected) {
    throw new WorldError('bad_length', `${what} is ${actual} bytes, expected ${expected}`);
  }
}

function checkTerrainHeader(minY: number, maxY: number): void {
  if (!Number.isFinite(minY) || !Number.isFinite(maxY)) bad('terrain range is not finite');
  if (Math.abs(minY) > MAX_ABS_Y || Math.abs(maxY) > MAX_ABS_Y) bad('terrain range is too large');
  if (minY > maxY) bad('terrain minY is above maxY');
}

export function parseTerrain(bytes: Uint8Array): TerrainData {
  const dv = view(bytes, 'terrain');
  if (dv.byteLength < TERRAIN_HEADER_BYTES) {
    throw new WorldError('bad_length', `terrain is ${dv.byteLength} bytes, header needs 16`);
  }
  checkMagic(dv, TERRAIN_MAGIC, 'terrain');
  const width = dv.getUint16(4, true);
  const height = dv.getUint16(6, true);
  if (width !== TERRAIN_SIZE || height !== TERRAIN_SIZE) {
    bad(`terrain is ${width} x ${height}, expected ${TERRAIN_SIZE} x ${TERRAIN_SIZE}`);
  }
  checkLength(dv.byteLength, TERRAIN_BYTES, 'terrain');
  const minY = dv.getFloat32(8, true);
  const maxY = dv.getFloat32(12, true);
  checkTerrainHeader(minY, maxY);
  const samples = new Uint16Array(width * height);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = dv.getUint16(TERRAIN_HEADER_BYTES + 2 * i, true);
  }
  return { width, height, minY, maxY, samples };
}

export function writeTerrain(t: TerrainData): Uint8Array {
  if (t.width !== TERRAIN_SIZE || t.height !== TERRAIN_SIZE) bad('terrain size must be 513 x 513');
  if (!(t.samples instanceof Uint16Array) || t.samples.length !== t.width * t.height) {
    bad('terrain samples must be a Uint16Array of width * height');
  }
  checkTerrainHeader(t.minY, t.maxY);
  const out = new Uint8Array(TERRAIN_BYTES);
  const dv = new DataView(out.buffer);
  out.set(TERRAIN_MAGIC, 0);
  dv.setUint16(4, t.width, true);
  dv.setUint16(6, t.height, true);
  dv.setFloat32(8, t.minY, true);
  dv.setFloat32(12, t.maxY, true);
  for (let i = 0; i < t.samples.length; i++) {
    dv.setUint16(TERRAIN_HEADER_BYTES + 2 * i, t.samples[i], true);
  }
  return out;
}

// Quantises heights in metres (row-major, 513 x 513) to the terrain.bin value range.
export function heightsToTerrain(heights: ArrayLike<number>): TerrainData {
  const n = TERRAIN_SIZE * TERRAIN_SIZE;
  if (heights.length !== n) bad(`expected ${n} heights, got ${heights.length}`);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const h = heights[i];
    if (!Number.isFinite(h)) bad('height is not finite');
    if (h < lo) lo = h;
    if (h > hi) hi = h;
  }
  const minY = Math.fround(lo);
  const maxY = Math.fround(hi);
  checkTerrainHeader(minY, maxY);
  const span = maxY - minY;
  const samples = new Uint16Array(n);
  if (span > 0) {
    for (let i = 0; i < n; i++) {
      samples[i] = Math.min(0xffff, Math.max(0, Math.round(((heights[i] - minY) / span) * 0xffff)));
    }
  }
  return { width: TERRAIN_SIZE, height: TERRAIN_SIZE, minY, maxY, samples };
}

// Checks the f32 values that are written (or were read), so a value that only rounds to an
// invalid f32 (a denormal half extent that becomes 0, say) is refused before it is written.
function checkDeck(deck: Deck, index: number): void {
  if (typeof deck !== 'object' || deck === null) bad(`deck ${index} is not a deck record`);
  const d = {
    centreX: Math.fround(deck.centreX),
    centreZ: Math.fround(deck.centreZ),
    halfX: Math.fround(deck.halfX),
    halfZ: Math.fround(deck.halfZ),
    yaw: Math.fround(deck.yaw),
    topY: Math.fround(deck.topY),
  };
  const finite = Object.values(d).every(Number.isFinite);
  if (!finite) bad(`deck ${index} has a value that is not finite`);
  if (d.centreX < 0 || d.centreX > WORLD_SIZE_M || d.centreZ < 0 || d.centreZ > WORLD_SIZE_M) {
    bad(`deck ${index} centre is outside the world`);
  }
  if (d.halfX <= 0 || d.halfX > WORLD_SIZE_M || d.halfZ <= 0 || d.halfZ > WORLD_SIZE_M) {
    bad(`deck ${index} half extent is outside 0..${WORLD_SIZE_M}`);
  }
  if (Math.abs(d.yaw) > MAX_ABS_YAW) bad(`deck ${index} yaw is outside +-${MAX_ABS_YAW}`);
  if (Math.abs(d.topY) > MAX_ABS_Y) bad(`deck ${index} topY is outside +-${MAX_ABS_Y}`);
}

export function parseDecks(bytes: Uint8Array): Deck[] {
  const dv = view(bytes, 'decks');
  if (dv.byteLength < DECKS_HEADER_BYTES) {
    throw new WorldError('bad_length', `decks is ${dv.byteLength} bytes, header needs 8`);
  }
  checkMagic(dv, DECKS_MAGIC, 'decks');
  const count = dv.getUint16(4, true);
  if (dv.getUint16(6, true) !== 0) bad('decks reserved field must be zero');
  checkLength(dv.byteLength, DECKS_HEADER_BYTES + count * DECK_BYTES, 'decks');
  const decks: Deck[] = [];
  for (let i = 0; i < count; i++) {
    const o = DECKS_HEADER_BYTES + i * DECK_BYTES;
    const deck: Deck = {
      centreX: dv.getFloat32(o, true),
      centreZ: dv.getFloat32(o + 4, true),
      halfX: dv.getFloat32(o + 8, true),
      halfZ: dv.getFloat32(o + 12, true),
      yaw: dv.getFloat32(o + 16, true),
      topY: dv.getFloat32(o + 20, true),
    };
    checkDeck(deck, i);
    decks.push(deck);
  }
  return decks;
}

export function writeDecks(decks: readonly Deck[]): Uint8Array {
  if (decks.length > 0xffff) bad('more than 65535 decks');
  // Indexed, never forEach: forEach skips holes and would write a zero record the parser rejects.
  for (let i = 0; i < decks.length; i++) checkDeck(decks[i], i);
  const out = new Uint8Array(DECKS_HEADER_BYTES + decks.length * DECK_BYTES);
  const dv = new DataView(out.buffer);
  out.set(DECKS_MAGIC, 0);
  dv.setUint16(4, decks.length, true);
  for (let i = 0; i < decks.length; i++) {
    const d = decks[i];
    const o = DECKS_HEADER_BYTES + i * DECK_BYTES;
    dv.setFloat32(o, d.centreX, true);
    dv.setFloat32(o + 4, d.centreZ, true);
    dv.setFloat32(o + 8, d.halfX, true);
    dv.setFloat32(o + 12, d.halfZ, true);
    dv.setFloat32(o + 16, d.yaw, true);
    dv.setFloat32(o + 20, d.topY, true);
  }
  return out;
}

// Returns a copy, so the caller can never alias a Buffer pool or a network buffer.
export function parseNav(bytes: Uint8Array): Uint8Array {
  view(bytes, 'nav');
  checkLength(bytes.byteLength, NAV_BYTES, 'nav');
  const nav = new Uint8Array(NAV_BYTES);
  for (let i = 0; i < NAV_BYTES; i++) {
    const v = bytes[i];
    if (v > Nav.blocked) bad(`nav byte ${i} is ${v}, expected 0, 1 or 2`);
    nav[i] = v;
  }
  return nav;
}

export function writeNav(nav: Uint8Array): Uint8Array {
  return parseNav(nav);
}
