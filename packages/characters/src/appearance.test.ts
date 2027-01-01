import { describe, expect, it } from 'vitest';
import {
  COSMONAUT_ARCHETYPE_ID,
  archetypePreset,
  decodeAppearance,
  encodeAppearance,
  loadCatalog,
  renderableAppearance,
  validateAppearance,
  type Appearance,
  type AppearanceReason,
} from './index';

const catalog = loadCatalog();
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const male = encodeAppearance(archetypePreset(catalog, 1, 'male'));

// Index of each field in the 24-byte code.
const AT = { byte0: 0, archetype: 1, skin: 2, haircut: 3, hairColour: 4 } as const;
const SLOT_AT = { top: 5, bottom: 6, outerwear: 7, shoes: 8, headwear: 9, back: 10, accessory: 11 };

function with_(edits: Record<number, number>): Uint8Array {
  const out = Uint8Array.from(male);
  for (const [index, value] of Object.entries(edits)) out[Number(index)] = value;
  return out;
}

const reason = (code: Uint8Array): AppearanceReason | 'ok' => {
  const result = validateAppearance(catalog, code);
  return result.ok ? 'ok' : result.reason;
};

describe('appearance code', () => {
  it('encodes the cosmonaut preset to golden bytes (male and female)', () => {
    expect(hex(male)).toBe('020103030301010001010100010100120107000000000000');
    expect(hex(encodeAppearance(archetypePreset(catalog, 1, 'female')))).toBe(
      '030103030301010001010100010100120107000000000000',
    );
    expect(male).toHaveLength(24);
  });

  it('round-trips through decode and validate', () => {
    for (const body of ['male', 'female'] as const) {
      const preset = archetypePreset(catalog, COSMONAUT_ARCHETYPE_ID, body);
      const decoded = decodeAppearance(catalog, encodeAppearance(preset));
      expect(decoded).toEqual({ ok: true, appearance: preset });
      expect(validateAppearance(catalog, encodeAppearance(preset))).toEqual({
        ok: true,
        appearance: preset,
      });
    }
  });

  it('keeps the version in bits 1 to 7 and the body in bit 0', () => {
    const a: Appearance = { ...archetypePreset(catalog, 1, 'female'), version: 127 };
    expect(encodeAppearance(a)[0]).toBe(0xff);
    expect(decodeAppearance(catalog, encodeAppearance(a))).toMatchObject({
      ok: false,
      reason: 'version',
    });
    const female = archetypePreset(catalog, 1, 'female');
    expect(encodeAppearance(female)[0]).toBe(0x03);
    expect(decodeAppearance(catalog, encodeAppearance(female))).toMatchObject({
      ok: true,
      appearance: { version: 1, body: 'female' },
    });
    expect(() => encodeAppearance({ ...a, version: 128 })).toThrow(RangeError);
  });

  it('refuses an unknown version or id instead of reporting ok', () => {
    const code = encodeAppearance(archetypePreset(catalog, 1, 'male'));
    expect(decodeAppearance(catalog, code)).toMatchObject({ ok: true });
    const badVersion = code.slice();
    badVersion[0] = 0x04;
    expect(decodeAppearance(catalog, badVersion)).toMatchObject({ ok: false, reason: 'version' });
    const badHaircut = code.slice();
    badHaircut[3] = 0xff;
    expect(decodeAppearance(catalog, badHaircut)).toMatchObject({ ok: false, reason: 'haircut' });
    const both = code.slice();
    both[0] = 0x04;
    both[3] = 0xff;
    expect(decodeAppearance(catalog, both).ok).toBe(false);
  });

  it('accepts what the catalog allows and gives a stable reason for everything else', () => {
    expect(reason(male)).toBe('ok');
    expect(reason(male.slice(0, 23))).toBe('length');
    expect(reason(Uint8Array.from([...male, 0]))).toBe('length');
    expect(reason(new Uint8Array(0))).toBe('length');
    expect(reason(with_({ [AT.byte0]: 0x04 }))).toBe('version');
    expect(reason(with_({ [AT.byte0]: 0x00 }))).toBe('version');
    expect(reason(with_({ [AT.archetype]: 2 }))).toBe('archetype');
    expect(reason(with_({ [AT.archetype]: 0 }))).toBe('archetype');
    expect(reason(with_({ [AT.hairColour]: 0 }))).toBe('hair_colour');
    expect(reason(with_({ [AT.hairColour]: 17 }))).toBe('hair_colour');
    expect(reason(with_({ [AT.haircut]: 2 }))).toBe('haircut');
    expect(reason(with_({ [AT.haircut]: 0 }))).toBe('haircut');
  });

  it('requires the skin to belong to the archetype skin family', () => {
    expect(catalog.skins.every((s) => s.family === 'human')).toBe(true);
    expect(reason(with_({ [AT.skin]: 12 }))).toBe('ok');
    expect(reason(with_({ [AT.skin]: 13 }))).toBe('skin');
    expect(reason(with_({ [AT.skin]: 0 }))).toBe('skin');
    const robotSkin = structuredClone(catalog) as typeof catalog;
    robotSkin.skins[11].family = 'robot';
    expect(validateAppearance(robotSkin, with_({ [AT.skin]: 12 }))).toMatchObject({
      ok: false,
      reason: 'skin',
    });
  });

  it('allows 0 only in optional slots, with colourway 0', () => {
    expect(reason(with_({ [SLOT_AT.outerwear]: 0 }))).toBe('ok');
    for (const slot of ['top', 'bottom', 'shoes'] as const) {
      expect(reason(with_({ [SLOT_AT[slot]]: 0 }))).toBe('slot');
    }
    for (const slot of ['outerwear', 'headwear', 'back', 'accessory'] as const) {
      expect(reason(with_({ [SLOT_AT[slot]]: 0, [SLOT_AT[slot] + 7]: 0 }))).toBe('ok');
      // An empty slot with a colourway is refused.
      expect(reason(with_({ [SLOT_AT[slot]]: 0, [SLOT_AT[slot] + 7]: 3 }))).toBe('colourway');
    }
    expect(reason(with_({ [SLOT_AT.accessory]: 1, [SLOT_AT.accessory + 7]: 1 }))).toBe('slot');
  });

  it('refuses a filled slot with colourway 0 or an unknown colourway', () => {
    expect(reason(with_({ [SLOT_AT.top + 7]: 0 }))).toBe('colourway');
    expect(reason(with_({ [SLOT_AT.outerwear]: 1, [SLOT_AT.outerwear + 7]: 0 }))).toBe('colourway');
    expect(reason(with_({ [SLOT_AT.outerwear]: 1, [SLOT_AT.outerwear + 7]: 5 }))).toBe('ok');
    expect(reason(with_({ [SLOT_AT.shoes + 7]: 25 }))).toBe('colourway');
    expect(reason(with_({ [SLOT_AT.shoes + 7]: 255 }))).toBe('colourway');
    expect(reason(with_({ [SLOT_AT.top]: 2 }))).toBe('slot');
  });

  it('applies the hairMode rules: cropped headwear needs a cropped haircut node', () => {
    const helmet = { [SLOT_AT.headwear]: 2 };
    const afro = 12;
    const ponytail = 6;
    expect(reason(with_({ [AT.haircut]: afro }))).toBe('ok'); // afro under the dome (full)
    expect(reason(with_({ ...helmet, [AT.haircut]: afro }))).toBe('hair_mode');
    expect(reason(with_({ ...helmet, [AT.haircut]: ponytail }))).toBe('ok');
    expect(reason(with_({ ...helmet, [AT.haircut]: 3 }))).toBe('ok');
    expect(reason(with_({ ...helmet, [AT.haircut]: 1 }))).toBe('ok'); // bald has a cropped variant
    expect(
      reason(with_({ [SLOT_AT.headwear]: 0, [SLOT_AT.headwear + 7]: 0, [AT.haircut]: afro })),
    ).toBe('ok');
  });

  it('lets hidden headwear take any haircut and honours unsupportedHaircuts', () => {
    const edited = structuredClone(catalog) as typeof catalog;
    edited.items.headwear[0].hairMode = 'hidden';
    expect(validateAppearance(edited, with_({ [AT.haircut]: 12 })).ok).toBe(true);
    edited.items.headwear[0].unsupportedHaircuts = [12];
    expect(validateAppearance(edited, with_({ [AT.haircut]: 12 }))).toMatchObject({
      ok: false,
      reason: 'unsupported_haircut',
    });
    expect(validateAppearance(edited, with_({ [AT.haircut]: 6 })).ok).toBe(true);
  });

  it('refuses every non-zero reserved byte 19 to 23', () => {
    for (let i = 19; i < 24; i++) {
      expect(reason(with_({ [i]: 1 }))).toBe('reserved');
      expect(reason(with_({ [i]: 255 }))).toBe('reserved');
    }
  });

  it('accepts every valid combination of the catalog and rejects a corrupt byte anywhere', () => {
    for (const body of [0, 1]) {
      for (const haircut of catalog.haircuts) {
        for (const hat of [0, ...catalog.items.headwear.map((h) => h.id)]) {
          const code = with_({
            [AT.byte0]: 2 | body,
            [AT.haircut]: haircut.id,
            [SLOT_AT.headwear]: hat,
            [SLOT_AT.headwear + 7]: hat === 0 ? 0 : 1,
          });
          const cropped = hat === 2 && !haircut.nodes.cropped;
          expect(reason(code)).toBe(cropped ? 'hair_mode' : 'ok');
        }
      }
    }
    for (let i = 0; i < 24; i++) {
      const code = with_({ [i]: 0xee });
      expect(reason(code), `byte ${i}`).not.toBe('ok');
    }
  });
});

describe('archetypePreset and renderableAppearance', () => {
  it('returns a valid appearance for each archetype and body', () => {
    for (const archetype of catalog.archetypes) {
      for (const body of ['male', 'female'] as const) {
        const preset = archetypePreset(catalog, archetype.id, body);
        expect(preset.body).toBe(body);
        expect(validateAppearance(catalog, encodeAppearance(preset)).ok).toBe(true);
      }
    }
    expect(() => archetypePreset(catalog, 99, 'male')).toThrow(RangeError);
  });

  it('returns a valid stored look unchanged', () => {
    const custom = with_({ [AT.haircut]: 12, [AT.byte0]: 3 });
    expect(renderableAppearance(catalog, custom)).toMatchObject({ haircut: 12, body: 'female' });
  });

  it('renders an invalid look as its archetype preset, keeping the body', () => {
    const bad = with_({ [AT.byte0]: 3, [SLOT_AT.headwear]: 2, [AT.haircut]: 12 });
    expect(renderableAppearance(catalog, bad)).toEqual(archetypePreset(catalog, 1, 'female'));
    expect(renderableAppearance(catalog, with_({ [19]: 9 }))).toEqual(
      archetypePreset(catalog, 1, 'male'),
    );
  });

  it('renders an unknown archetype or a malformed length as the Cosmonaut', () => {
    expect(renderableAppearance(catalog, with_({ [AT.archetype]: 77, [AT.byte0]: 3 }))).toEqual(
      archetypePreset(catalog, COSMONAUT_ARCHETYPE_ID, 'female'),
    );
    expect(renderableAppearance(catalog, new Uint8Array(0))).toEqual(
      archetypePreset(catalog, 1, 'male'),
    );
    expect(renderableAppearance(catalog, Uint8Array.from([3, 77]))).toEqual(
      archetypePreset(catalog, 1, 'female'),
    );
  });
});
