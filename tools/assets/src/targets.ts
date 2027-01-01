import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { PackChecks } from './check';
import type { RigContract } from './gates/rig';
import { parseRigContract } from './gates/rigContract';
import humanoidRig from '../../../assets/blender/characters/humanoid_rig.json';
import { repoRoot } from './paths';

export interface Target {
  name: string;
  /** Blender script, relative to the repository. It writes `<stem>.glb`, `<stem>.materials.json` and the maps into `--out`. */
  script: string;
  stem: string;
  /** The pack's .gltf below the runtime folder, without the extension. */
  pack: string;
  /** Promote to `apps/web/public/assets` once every gate passed; fixtures are only built and checked. */
  promote: boolean;
  /** The frozen rig, relative to the repository; `rig-baseline` writes it and a review diffs it. */
  rig: string;
  /** The joints each LOD band keeps; `rig-baseline` writes them into the rig file. */
  rigLods: RigContract['lods'];
  /** Bits for texture coordinates after quantising (characters need 14 to keep a 2K atlas sharp). */
  quantiseTexcoord?: number;
  checks: Omit<PackChecks, 'rig'>;
}

const FIXTURE_PARTS = ['body', 'top_01_fixture_vest', 'headwear_01_fixture_cap'];
const BANDS = ['lod0', 'lod1', 'lod2'] as const;
const COSMONAUT_PARTS = [
  'body',
  'top_01_cosmonaut_suit',
  'bottom_01_cosmonaut_suit',
  'shoes_01_cosmonaut_boots',
  'headwear_01_cosmonaut_dome',
  'back_01_cosmonaut_backpack',
  'hair_03_short',
];
// Bands built so far; lod1 and lod2 are added with their builders.
const COSMONAUT_BANDS = ['lodH', 'lod0'] as const;

export const TARGETS: Record<string, Target> = {
  fixture: {
    name: 'fixture',
    script: 'assets/blender/fixtures/pipeline_fixture.py',
    stem: 'fixture',
    pack: 'characters/fixture',
    promote: false,
    rig: 'assets/blender/fixtures/fixture.rig.json',
    rigLods: {
      lod1: ['j00_root', 'j01_spine', 'j02_head', 'j03_arm_l'],
      lod2: ['j00_root', 'j01_spine', 'j02_head'],
    },
    checks: {
      parts: { required: FIXTURE_PARTS, bands: BANDS },
      composition: FIXTURE_PARTS,
      bands: BANDS,
      // The fixture's 128 px atlas measures 59 px/m on the body and 126 to 145 px/m on the trim and cap.
      density: [
        { material: /^mat_body$/, min: { lod0: 50, lod1: 50, lod2: 50 } },
        { material: /^mat_trim$/, min: { lod0: 100, lod1: 100, lod2: 100 } },
      ],
    },
  },
  cosmonaut: {
    name: 'cosmonaut',
    script: 'assets/blender/characters/cosmonaut.py',
    stem: 'cosmonaut',
    pack: 'characters/cosmonaut',
    promote: false,
    rig: 'assets/blender/characters/cosmonaut.rig.json',
    rigLods: { lod1: humanoidRig.lods.lod1, lod2: humanoidRig.lods.lod2 },
    quantiseTexcoord: 14,
    checks: {
      parts: { required: COSMONAUT_PARTS, bands: COSMONAUT_BANDS },
      composition: COSMONAUT_PARTS,
      bands: COSMONAUT_BANDS,
      density: [],
    },
  },
};

export function findTarget(name: string | undefined): Target {
  const target = name && Object.hasOwn(TARGETS, name) ? TARGETS[name] : undefined;
  if (!target) {
    throw new Error(
      `${name ? `unknown target "${name}"` : 'a target is required'}; targets: ${Object.keys(TARGETS).join(', ')}`,
    );
  }
  return target;
}

/** The target's checks with its frozen rig read from the committed file. */
export async function loadChecks(target: Target): Promise<PackChecks> {
  let text: string;
  try {
    text = await readFile(path.join(repoRoot, target.rig), 'utf8');
  } catch (error) {
    throw new Error(
      `the rig file ${target.rig} cannot be read; create it with "npm run assets:rig-baseline -- ${target.name}"`,
      { cause: error },
    );
  }
  return { ...target.checks, rig: parseRigContract(JSON.parse(text)) };
}

/** What the runtime check uses to look up the checks of the target a manifest entry names. */
export async function checksForTarget(name: string): Promise<PackChecks | undefined> {
  return Object.hasOwn(TARGETS, name) ? loadChecks(TARGETS[name]) : undefined;
}
