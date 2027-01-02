export const SLOT_NAMES = [
  'top',
  'bottom',
  'outerwear',
  'shoes',
  'headwear',
  'back',
  'accessory',
] as const;
export type SlotName = (typeof SLOT_NAMES)[number];

export type HairMode = 'full' | 'cropped' | 'hidden';
export const HAIR_MODES: readonly HairMode[] = ['full', 'cropped', 'hidden'];

export interface SlotDef {
  name: SlotName;
  optional: boolean;
}
export interface Skin {
  id: number;
  family: string;
  name: string;
  rgb: string;
}
export interface HairColour {
  id: number;
  name: string;
  rgb: string;
}
export interface Colourway {
  id: number;
  name: string;
  main: string;
  trim: string;
  accent: string;
}
export interface Haircut {
  id: number;
  name: string;
  nodes: { full: string; cropped?: string };
}
export interface Intersection {
  with: string;
  maxMm: number;
  reason?: string;
}
export interface Item {
  id: number;
  name: string;
  node: string;
  hides: string[];
  layer: 1 | 2 | 3;
  hairMode?: HairMode;
  sleepBand?: boolean;
  /** Named detail nodes the item's part carries as `<node>__<detail>_<band>` children at the high bands. */
  detail?: string[];
  unsupportedHaircuts?: number[];
  intersections?: Intersection[];
}
export interface ArchetypePreset {
  skin: number;
  haircut: number;
  hairColour: number;
  top: number;
  bottom: number;
  outerwear: number;
  shoes: number;
  headwear: number;
  back: number;
  accessory: number;
  colourways: Record<SlotName, number>;
}
export interface Archetype {
  id: number;
  name: string;
  skinFamily: string;
  preset: ArchetypePreset;
}
export interface Catalog {
  version: number;
  regions: string[];
  slots: SlotDef[];
  skins: Skin[];
  hairColours: HairColour[];
  colourways: Colourway[];
  archetypes: Archetype[];
  haircuts: Haircut[];
  items: Record<SlotName, Item[]>;
}
