import { SLOT_NAMES, type Archetype, type Catalog, type SlotName } from './catalogTypes';

export const APPEARANCE_VERSION = 1;
export const APPEARANCE_CODE_BYTES = 24;
export const APPEARANCE_RESERVED_FROM = 19;
export const COSMONAUT_ARCHETYPE_ID = 1;

export type Body = 'male' | 'female';

export interface Appearance {
  version: number;
  body: Body;
  archetype: number;
  skin: number;
  haircut: number;
  hairColour: number;
  slots: Record<SlotName, number>;
  colourways: Record<SlotName, number>;
}

export type AppearanceReason =
  | 'length'
  | 'version'
  | 'body'
  | 'reserved'
  | 'archetype'
  | 'skin'
  | 'haircut'
  | 'hair_colour'
  | 'slot'
  | 'colourway'
  | 'hair_mode'
  | 'unsupported_haircut';

export type AppearanceResult =
  { ok: true; appearance: Appearance } | { ok: false; reason: AppearanceReason; detail: string };

const fail = (reason: AppearanceReason, detail: string): AppearanceResult => ({
  ok: false,
  reason,
  detail,
});

function byte(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new RangeError(`${what} ${value} is not a byte`);
  }
  return value;
}

// byte 0 = version << 1 | body; 1-4 archetype, skin, haircut, hair colour; 5-11 slot ids;
// 12-18 colourways; 19-23 reserved zero.
export function encodeAppearance(a: Appearance): Uint8Array {
  const out = new Uint8Array(APPEARANCE_CODE_BYTES);
  if (!Number.isInteger(a.version) || a.version < 0 || a.version > 127) {
    throw new RangeError(`version ${a.version} does not fit 7 bits`);
  }
  if (a.body !== 'male' && a.body !== 'female') throw new RangeError(`body ${String(a.body)}`);
  out[0] = (a.version << 1) | (a.body === 'female' ? 1 : 0);
  out[1] = byte(a.archetype, 'archetype');
  out[2] = byte(a.skin, 'skin');
  out[3] = byte(a.haircut, 'haircut');
  out[4] = byte(a.hairColour, 'hairColour');
  SLOT_NAMES.forEach((slot, i) => {
    out[5 + i] = byte(a.slots[slot], slot);
    out[12 + i] = byte(a.colourways[slot], `${slot} colourway`);
  });
  return out;
}

// Structural unpack only: exact length and zero reserved bytes. Private; the public decoder is
// decodeAppearance, which also validates against the catalogue.
function unpackAppearance(code: Uint8Array): AppearanceResult {
  if (code.length !== APPEARANCE_CODE_BYTES) {
    return fail('length', `${code.length} bytes, not ${APPEARANCE_CODE_BYTES}`);
  }
  if (code.subarray(APPEARANCE_RESERVED_FROM).some((b) => b !== 0)) {
    return fail('reserved', 'bytes 19-23 must be zero');
  }
  const slots = {} as Record<SlotName, number>;
  const colourways = {} as Record<SlotName, number>;
  SLOT_NAMES.forEach((slot, i) => {
    slots[slot] = code[5 + i];
    colourways[slot] = code[12 + i];
  });
  return {
    ok: true,
    appearance: {
      version: code[0] >> 1,
      body: (code[0] & 1) === 1 ? 'female' : 'male',
      archetype: code[1],
      skin: code[2],
      haircut: code[3],
      hairColour: code[4],
      slots,
      colourways,
    },
  };
}

// Every rule except length and reserved bytes, which only exist in the byte form.
export function validateAppearanceFields(catalog: Catalog, a: Appearance): AppearanceResult {
  if (a.version !== APPEARANCE_VERSION) return fail('version', `version ${a.version}`);
  if (a.body !== 'male' && a.body !== 'female') return fail('body', `body ${String(a.body)}`);
  const archetype = catalog.archetypes.find((row) => row.id === a.archetype);
  if (!archetype) return fail('archetype', `archetype ${a.archetype}`);
  const skin = catalog.skins.find((row) => row.id === a.skin);
  if (!skin || skin.family !== archetype.skinFamily) {
    return fail('skin', `skin ${a.skin} is not in the ${archetype.skinFamily} family`);
  }
  const haircut = catalog.haircuts.find((row) => row.id === a.haircut);
  if (!haircut) return fail('haircut', `haircut ${a.haircut}`);
  if (!catalog.hairColours.some((row) => row.id === a.hairColour)) {
    return fail('hair_colour', `hair colour ${a.hairColour}`);
  }
  for (const def of catalog.slots) {
    const id = a.slots[def.name];
    const colourway = a.colourways[def.name];
    if (id === 0) {
      if (!def.optional) return fail('slot', `${def.name} cannot be empty`);
      if (colourway !== 0) return fail('colourway', `empty ${def.name} needs colourway 0`);
    } else {
      if (!catalog.items[def.name].some((row) => row.id === id)) {
        return fail('slot', `${def.name} ${id}`);
      }
      if (!catalog.colourways.some((row) => row.id === colourway)) {
        return fail('colourway', `${def.name} colourway ${colourway}`);
      }
    }
  }
  const hat = catalog.items.headwear.find((row) => row.id === a.slots.headwear);
  if (hat) {
    if (hat.hairMode === 'cropped' && !haircut.nodes.cropped) {
      return fail('hair_mode', `${hat.name} needs a haircut with a cropped variant`);
    }
    if (hat.unsupportedHaircuts?.includes(haircut.id)) {
      return fail('unsupported_haircut', `${hat.name} does not support ${haircut.name}`);
    }
  }
  return { ok: true, appearance: a };
}

// Decodes the 24 bytes and validates every rule, so ok means the appearance is renderable.
export function decodeAppearance(catalog: Catalog, code: Uint8Array): AppearanceResult {
  const unpacked = unpackAppearance(code);
  return unpacked.ok ? validateAppearanceFields(catalog, unpacked.appearance) : unpacked;
}

export const validateAppearance = decodeAppearance;

export function presetAppearance(archetype: Archetype, body: Body): Appearance {
  const { preset } = archetype;
  const slots = {} as Record<SlotName, number>;
  for (const slot of SLOT_NAMES) slots[slot] = preset[slot];
  return {
    version: APPEARANCE_VERSION,
    body,
    archetype: archetype.id,
    skin: preset.skin,
    haircut: preset.haircut,
    hairColour: preset.hairColour,
    slots,
    colourways: { ...preset.colourways },
  };
}

export function archetypePreset(catalog: Catalog, archetypeId: number, body: Body): Appearance {
  const archetype = catalog.archetypes.find((row) => row.id === archetypeId);
  if (!archetype) throw new RangeError(`unknown archetype ${archetypeId}`);
  return presetAppearance(archetype, body);
}

// What to draw for a stored value that no longer validates (§7.3): its archetype's preset in the
// same body, or the Small Cosmonaut when the archetype is unknown.
export function renderableAppearance(catalog: Catalog, code: Uint8Array): Appearance {
  const result = validateAppearance(catalog, code);
  if (result.ok) return result.appearance;
  const body: Body = code.length > 0 && (code[0] & 1) === 1 ? 'female' : 'male';
  const known = code.length > 1 && catalog.archetypes.some((row) => row.id === code[1]);
  return archetypePreset(catalog, known ? code[1] : COSMONAUT_ARCHETYPE_ID, body);
}
