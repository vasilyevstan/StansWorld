import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { PackChecks } from './check';
import { checkBodyHeight } from './gates/bodyHeight';
import { checkBodyRegions } from './gates/bodyRegions';
import { checkHairLocks } from './gates/hairLocks';
import { checkPoseGates } from './gates/poseGates';
import { checkSubmissionClasses } from './gates/submissions';
import type { RigContract } from './gates/rig';
import { parseRigContract } from './gates/rigContract';
import humanoidRig from '../../../assets/blender/characters/humanoid_rig.json';
import { repoRoot } from './paths';
import catalog from '../../../packages/characters/catalog.json';
import type { CatalogShape } from './catalog';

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
  /** `assets:verify` also re-derives the E1 pose fixture with Blender. */
  verifiesPoseFixture?: boolean;
  /** `assets:verify` also compares the pack it just built with Blender's own depsgraph result (E2a and E2b). */
  verifiesPoseOracle?: boolean;
  /** `assets:verify` also judges the runtime band's pose, rim, free arc, facing and visibility on the pack it just built (G6). */
  verifiesBand?: boolean;
  /** The build compares the optimised clips with the exported intermediate (gate 5). */
  checksClipFidelity?: boolean;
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
// The catalog also lists the cropped hair; it is built for the helmet but the preset does not wear it.
const COSMONAUT_REQUIRED = [...COSMONAUT_PARTS, 'hair_03_short_cropped'];
const COSMONAUT_BANDS = ['lodH', 'lod0', 'lod1', 'lod2'] as const;
// The runtime fixture (docs/ART.md, tests/fixtures/README.md): two packs over one atlas.
const RUNTIME_PARTS = [
  'body',
  'top_01_runtime_vest',
  'headwear_01_runtime_cap',
  'hair_01_runtime_cards',
  'visor_01_runtime_glass',
];
const RUNTIME_RIG_LODS = {
  lod1: ['j00_root', 'j01_spine', 'j02_head', 'j03_arm_l', 'j04_arm_r', 'j07_tail'],
  lod2: ['j00_root', 'j01_spine', 'j02_head', 'j07_tail'],
};
// Measured minimums (build of the fixture): atlas 97.1, hair 285.2, glass 750.6 at lod0 and 918.6 at lodH px/m.
const RUNTIME_DENSITY = [
  { material: /^mat_atlas$/, min: { lodH: 80, lod0: 80, lod1: 80, lod2: 80 } },
  { material: /^mat_hair$/, min: { lodH: 230, lod0: 230, lod1: 230 } },
  { material: /^mat_glass$/, min: { lodH: 600, lod0: 600 } },
];

function runtimeTarget(name: string, stem: string): Target {
  return {
    name,
    script: 'assets/blender/fixtures/runtime_fixture.py',
    stem,
    pack: `characters/${stem}`,
    promote: false,
    rig: 'assets/blender/fixtures/runtime.rig.json',
    rigLods: RUNTIME_RIG_LODS,
    checks: {
      parts: { required: RUNTIME_PARTS, bands: COSMONAUT_BANDS },
      composition: RUNTIME_PARTS,
      bands: COSMONAUT_BANDS,
      density: RUNTIME_DENSITY,
    },
  };
}

// Bands that carry named detail nodes; lod1 and lod2 bake only some of them into the part mesh (docs/CHARACTERS.md).
// The bare body is 1.200 m; with the dome the character is this tall (recorded, plan 5.3).
const COSMONAUT_TOTAL_HEIGHT = 1.262;
const COSMONAUT_DETAIL_BANDS = ['lodH', 'lod0'] as const;
// Detail nodes come from the catalog items; the body and the hair are not items.
const COSMONAUT_DETAIL: Record<string, string[]> = {
  ...Object.fromEntries(
    Object.values((catalog as CatalogShape).items)
      .flat()
      .filter((item) => item.detail)
      .map((item) => [item.node, item.detail as string[]]),
  ),
  body: ['eyes', 'eyelids', 'brows', 'nose', 'lips', 'ears'],
  hair_03_short: ['cards', 'flyaways'],
};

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
  runtime: runtimeTarget('runtime', 'runtime_a'),
  runtime_b: runtimeTarget('runtime_b', 'runtime_b'),
  cosmonaut: {
    name: 'cosmonaut',
    script: 'assets/blender/characters/cosmonaut.py',
    stem: 'cosmonaut',
    pack: 'characters/cosmonaut',
    promote: false,
    rig: 'assets/blender/characters/cosmonaut.rig.json',
    rigLods: { lod1: humanoidRig.lods.lod1, lod2: humanoidRig.lods.lod2 },
    quantiseTexcoord: 14,
    verifiesPoseFixture: true,
    verifiesPoseOracle: true,
    verifiesBand: true,
    checksClipFidelity: true,
    checks: {
      parts: {
        required: COSMONAUT_REQUIRED,
        bands: COSMONAUT_BANDS,
        detail: COSMONAUT_DETAIL,
        detailBands: COSMONAUT_DETAIL_BANDS,
      },
      composition: COSMONAUT_PARTS,
      bands: COSMONAUT_BANDS,
      // Measured minimums (pack of closure round 2): atlas 771.9 lodH, 714.0 lod0, 756.4 lod1, 723.6 lod2; glass 317.4 to 324.2; hair 1771.9 lodH, 1804.9 lod0, 1649.0 lod1, 1696.1 lod2.
      density: [
        { material: /^cosmo_atlas$/, min: { lodH: 768, lod0: 384, lod1: 720, lod2: 720 } },
        { material: /^cosmo_glass$/, min: { lodH: 300, lod0: 300, lod1: 300, lod2: 300 } },
        { material: /^cosmo_hair$/, min: { lodH: 1400, lod0: 1400, lod1: 1400, lod2: 1400 } },
      ],
      extra: (json, decoded, stage) => [
        ...checkBodyRegions(json, COSMONAUT_BANDS),
        ...checkSubmissionClasses(json, COSMONAUT_PARTS, COSMONAUT_BANDS, {
          atlas: 'cosmo_atlas',
          hair: 'cosmo_hair',
          glass: 'cosmo_glass',
        }),
        ...checkBodyHeight(json, COSMONAUT_PARTS, COSMONAUT_TOTAL_HEIGHT),
        ...checkHairLocks(json),
        // The pose limits were measured on the 8-bit pack: never judged on the float intermediate (L64).
        ...(stage === 'intermediate' ? [] : checkPoseGates(decoded)),
      ],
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
