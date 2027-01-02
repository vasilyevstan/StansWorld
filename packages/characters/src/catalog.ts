import catalogJson from '../catalog.json';
import { COSMONAUT_ARCHETYPE_ID, presetAppearance, validateAppearanceFields } from './appearance';
import {
  HAIR_MODES,
  SLOT_NAMES,
  type Archetype,
  type ArchetypePreset,
  type Catalog,
  type Colourway,
  type HairColour,
  type HairMode,
  type Haircut,
  type Intersection,
  type Item,
  type Skin,
  type SlotDef,
  type SlotName,
} from './catalogTypes';

export * from './catalogTypes';

export class CatalogError extends Error {
  readonly path: string;
  constructor(path: string, problem: string) {
    super(`${path}: ${problem}`);
    this.name = 'CatalogError';
    this.path = path;
  }
}

type Obj = Record<string, unknown>;

const RGB = /^#[0-9a-fA-F]{6}$/;
const OPTIONAL_SLOTS: readonly SlotName[] = ['outerwear', 'headwear', 'back', 'accessory'];
const pad = (id: number) => String(id).padStart(2, '0');

function obj(value: unknown, path: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CatalogError(path, 'must be an object');
  }
  return value as Obj;
}

function arr(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new CatalogError(path, 'must be an array');
  return value;
}

function str(o: Obj, key: string, path: string): string {
  const value = o[key];
  if (typeof value !== 'string' || value === '') {
    throw new CatalogError(`${path}.${key}`, 'must be a non-empty string');
  }
  return value;
}

function rgb(o: Obj, key: string, path: string): string {
  const value = str(o, key, path);
  if (!RGB.test(value)) throw new CatalogError(`${path}.${key}`, `"${value}" is not #rrggbb`);
  return value;
}

function int(o: Obj, key: string, path: string, min: number, max: number): number {
  const value = o[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new CatalogError(`${path}.${key}`, `must be an integer from ${min} to ${max}`);
  }
  return value;
}

// Rows of a table: ids are 1 to 255, unique and ascending.
function table<T extends { id: number }>(
  value: unknown,
  path: string,
  row: (o: Obj, at: string) => T,
): T[] {
  const rows = arr(value, path).map((raw, i) => {
    const at = `${path}[${i}]`;
    const o = obj(raw, at);
    const parsed = row(o, at);
    parsed.id = int(o, 'id', at, 1, 255);
    return parsed;
  });
  rows.forEach((r, i) => {
    if (i > 0 && r.id <= rows[i - 1].id) {
      throw new CatalogError(`${path}[${i}].id`, `${r.id} is not greater than ${rows[i - 1].id}`);
    }
  });
  return rows;
}

function node(o: Obj, key: string, at: string, prefix: string, id: number): string {
  const value = str(o, key, at);
  if (!new RegExp(`^${prefix}_${pad(id)}_[a-z0-9_]+$`).test(value)) {
    throw new CatalogError(`${at}.${key}`, `"${value}" must match ${prefix}_${pad(id)}_<name>`);
  }
  return value;
}

export function parseCatalog(input: unknown): Catalog {
  const root = obj(input, 'catalog');
  const version = int(root, 'version', 'catalog', 1, 1);

  const regions = arr(root.regions, 'catalog.regions').map((r, i) => {
    if (typeof r !== 'string' || r === '') {
      throw new CatalogError(`catalog.regions[${i}]`, 'must be a non-empty string');
    }
    return r;
  });
  if (new Set(regions).size !== regions.length) {
    throw new CatalogError('catalog.regions', 'has duplicates');
  }

  const slotRows = arr(root.slots, 'catalog.slots');
  if (slotRows.length !== SLOT_NAMES.length) {
    throw new CatalogError('catalog.slots', `must declare the ${SLOT_NAMES.length} slots`);
  }
  const slots = slotRows.map((raw, i): SlotDef => {
    const at = `catalog.slots[${i}]`;
    const o = obj(raw, at);
    if (o.name !== SLOT_NAMES[i]) {
      throw new CatalogError(`${at}.name`, `must be "${SLOT_NAMES[i]}" (appearance-code order)`);
    }
    if (typeof o.optional !== 'boolean')
      throw new CatalogError(`${at}.optional`, 'must be a boolean');
    if (o.optional !== OPTIONAL_SLOTS.includes(SLOT_NAMES[i])) {
      throw new CatalogError(
        `${at}.optional`,
        `must be ${!o.optional} in v1 (top, bottom and shoes are required; the rest optional)`,
      );
    }
    return { name: SLOT_NAMES[i], optional: o.optional };
  });

  const skins = table<Skin>(root.skins, 'catalog.skins', (o, at) => ({
    id: 0,
    family: str(o, 'family', at),
    name: str(o, 'name', at),
    rgb: rgb(o, 'rgb', at),
  }));
  const hairColours = table<HairColour>(root.hairColours, 'catalog.hairColours', (o, at) => ({
    id: 0,
    name: str(o, 'name', at),
    rgb: rgb(o, 'rgb', at),
  }));
  const colourways = table<Colourway>(root.colourways, 'catalog.colourways', (o, at) => ({
    id: 0,
    name: str(o, 'name', at),
    main: rgb(o, 'main', at),
    trim: rgb(o, 'trim', at),
    accent: rgb(o, 'accent', at),
  }));
  const haircuts = table<Haircut>(root.haircuts, 'catalog.haircuts', (o, at) => {
    const id = int(o, 'id', at, 1, 255);
    const nodes = obj(o.nodes, `${at}.nodes`);
    const parsed: Haircut = {
      id,
      name: str(o, 'name', at),
      nodes: { full: node(nodes, 'full', `${at}.nodes`, 'hair', id) },
    };
    if (nodes.cropped !== undefined) {
      parsed.nodes.cropped = node(nodes, 'cropped', `${at}.nodes`, 'hair', id);
    }
    return parsed;
  });
  const haircutIds = new Set(haircuts.map((h) => h.id));

  const itemsRoot = obj(root.items, 'catalog.items');
  const unknownSlot = Object.keys(itemsRoot).find(
    (k) => !(SLOT_NAMES as readonly string[]).includes(k),
  );
  if (unknownSlot) throw new CatalogError(`catalog.items.${unknownSlot}`, 'is not a slot');
  const items = {} as Record<SlotName, Item[]>;
  for (const slot of SLOT_NAMES) {
    items[slot] = table<Item>(itemsRoot[slot], `catalog.items.${slot}`, (o, at) => {
      const id = int(o, 'id', at, 1, 255);
      const hides = arr(o.hides, `${at}.hides`).map((r, i) => {
        if (typeof r !== 'string' || !regions.includes(r)) {
          throw new CatalogError(`${at}.hides[${i}]`, `"${String(r)}" is not a declared region`);
        }
        return r;
      });
      const item: Item = {
        id,
        name: str(o, 'name', at),
        node: node(o, 'node', at, slot, id),
        hides,
        layer: int(o, 'layer', at, 1, 3) as 1 | 2 | 3,
      };
      if (o.sleepBand !== undefined) {
        if (typeof o.sleepBand !== 'boolean') {
          throw new CatalogError(`${at}.sleepBand`, 'must be a boolean');
        }
        item.sleepBand = o.sleepBand;
      }
      if (o.detail !== undefined) {
        const names = arr(o.detail, `${at}.detail`).map((d, i) => {
          if (typeof d !== 'string' || !/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(d)) {
            throw new CatalogError(`${at}.detail[${i}]`, 'must be a lower_snake_case name');
          }
          return d;
        });
        if (new Set(names).size !== names.length) {
          throw new CatalogError(`${at}.detail`, 'has a duplicate name');
        }
        item.detail = names;
      }
      if (slot === 'headwear') {
        const mode = o.hairMode;
        if (!HAIR_MODES.includes(mode as HairMode)) {
          throw new CatalogError(`${at}.hairMode`, 'must be full, cropped or hidden');
        }
        item.hairMode = mode as HairMode;
      } else if (o.hairMode !== undefined) {
        throw new CatalogError(`${at}.hairMode`, 'is only valid on headwear');
      }
      if (o.unsupportedHaircuts !== undefined) {
        if (slot !== 'headwear') {
          throw new CatalogError(`${at}.unsupportedHaircuts`, 'is only valid on headwear');
        }
        item.unsupportedHaircuts = arr(o.unsupportedHaircuts, `${at}.unsupportedHaircuts`).map(
          (h, i) => {
            if (typeof h !== 'number' || !haircutIds.has(h)) {
              throw new CatalogError(
                `${at}.unsupportedHaircuts[${i}]`,
                'is not a declared haircut',
              );
            }
            return h;
          },
        );
      }
      if (o.intersections !== undefined) {
        item.intersections = arr(o.intersections, `${at}.intersections`).map((raw, i) => {
          const where = `${at}.intersections[${i}]`;
          const x = obj(raw, where);
          const target = str(x, 'with', where);
          const match = /^haircut:(\d+)$/.exec(target);
          if (!match || !haircutIds.has(Number(match[1]))) {
            throw new CatalogError(`${where}.with`, `"${target}" must be haircut:<declared id>`);
          }
          const maxMm = x.maxMm;
          if (typeof maxMm !== 'number' || !(maxMm > 0)) {
            throw new CatalogError(`${where}.maxMm`, 'must be a positive number');
          }
          const parsed: Intersection = { with: target, maxMm };
          if (x.reason !== undefined) parsed.reason = str(x, 'reason', where);
          return parsed;
        });
      }
      return item;
    });
  }

  const nodes = [
    ...haircuts.flatMap((h) => Object.values(h.nodes)),
    ...SLOT_NAMES.flatMap((slot) => items[slot].map((i) => i.node)),
  ];
  const seen = new Set<string>();
  for (const name of nodes) {
    if (seen.has(name)) throw new CatalogError('catalog', `glTF node "${name}" is used twice`);
    seen.add(name);
  }

  const archetypes = table<Archetype>(root.archetypes, 'catalog.archetypes', (o, at) => {
    const p = obj(o.preset, `${at}.preset`);
    const pat = `${at}.preset`;
    const cw = obj(p.colourways, `${pat}.colourways`);
    const colourwayMap = {} as Record<SlotName, number>;
    const preset: Partial<ArchetypePreset> = {
      skin: int(p, 'skin', pat, 1, 255),
      haircut: int(p, 'haircut', pat, 1, 255),
      hairColour: int(p, 'hairColour', pat, 1, 255),
    };
    for (const slot of SLOT_NAMES) {
      preset[slot] = int(p, slot, pat, 0, 255);
      colourwayMap[slot] = int(cw, slot, `${pat}.colourways`, 0, 255);
    }
    preset.colourways = colourwayMap;
    return {
      id: 0,
      name: str(o, 'name', at),
      skinFamily: str(o, 'skinFamily', at),
      preset: preset as ArchetypePreset,
    };
  });

  if (!archetypes.some((a) => a.id === COSMONAUT_ARCHETYPE_ID)) {
    throw new CatalogError(
      'catalog.archetypes',
      `must include archetype ${COSMONAUT_ARCHETYPE_ID}, the Small Cosmonaut fallback`,
    );
  }

  const catalog: Catalog = {
    version,
    regions,
    slots,
    skins,
    hairColours,
    colourways,
    archetypes,
    haircuts,
    items,
  };

  for (const archetype of archetypes) {
    for (const body of ['male', 'female'] as const) {
      const result = validateAppearanceFields(catalog, presetAppearance(archetype, body));
      if (!result.ok) {
        const where = `catalog.archetypes[id ${archetype.id}].preset`;
        throw new CatalogError(where, `is not a valid ${body} appearance: ${result.reason}`);
      }
    }
  }
  return catalog;
}

// The bundled catalog.json, validated on first use.
let bundled: Catalog | undefined;
export function loadCatalog(input?: unknown): Catalog {
  if (input !== undefined) return parseCatalog(input);
  bundled ??= parseCatalog(catalogJson);
  return bundled;
}
