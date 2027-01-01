import { WorldError } from './errors';

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function update(crc: number, bytes: Uint8Array): number {
  let c = crc;
  for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c;
}

// CRC-32 (IEEE 802.3) of the three world files, each preceded by its length as u32 little-endian.
export function worldHash(terrain: Uint8Array, decks: Uint8Array, nav: Uint8Array): number {
  let crc = 0xffffffff;
  for (const part of [terrain, decks, nav]) {
    if (!(part instanceof Uint8Array)) throw new WorldError('bad_argument', 'part is not bytes');
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, part.length, true);
    crc = update(update(crc, len), part);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
