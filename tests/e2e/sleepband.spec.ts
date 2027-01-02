// G6 in a real browser (M1c-2b): the sleep band of a lying cosmonaut, judged on rendered pixels.
// The band is drawn by the runtime's own layer over a stand-in for the dome's rim, built from the
// band spec, in the committed lying pose (BAND_POSE); no glTF is loaded, so the run needs neither
// Blender nor a built pack. `npm run band:real` (tests/e2e/bandReal.md) runs the same judgement on
// the real pack locally. Every measure is printed with its limit and its margin, and every control
// goes through the same `shoot` and `judge` as the gate.
// This file runs in the characters project (own server and data directory; playwright.config.ts).
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import { SLEEP_BAND_SPECS, type BandSpec } from '../../packages/characters/src/sleepBand';
import { BAND_POSE, copyNormal } from '../../tools/assets/src/gates/bandPose';
import {
  type BandLimits,
  type BandMeasure,
  CONTRAST_FLOOR,
  HEIGHT_FLOOR_PX,
  distanceAtFloor,
  judgeBand,
  legibleCone,
  measureBand,
} from '../../tools/assets/src/gates/bandPixels';

const POLL = { timeout: 25_000 };
const SPEC = SLEEP_BAND_SPECS[1];
const POSE = BAND_POSE.bindToPosed;
const PITCH_RAD = 0.35;
const DISTANCE_M = 6;
// Where evidence sheets go, when asked for.
const EVIDENCE = process.env.BAND_EVIDENCE;

type Vec = [number, number, number];
interface RenderedBand {
  width: number;
  height: number;
  ink: string;
  strip: string;
  lit: string;
}
interface Shot {
  spec?: BandSpec;
  // Degrees round the vertical from the direction that faces the shipped copy.
  azimuthDeg?: number;
  pitchRad?: number;
  distanceM?: number;
  scale?: number;
  night?: number;
  blankText?: boolean;
  noRim?: boolean;
}
interface Win {
  __stansworld?: { snapshot(): { state: string }; characters: unknown };
}

const apply = (m: readonly number[], x: number, y: number, z: number): Vec => [
  m[0] * x + m[4] * y + m[8] * z + m[12],
  m[1] * x + m[5] * y + m[9] * z + m[13],
  m[2] * x + m[6] * y + m[10] * z + m[14],
];

// The camera of a shot: on the shipped copy's side, turned `azimuthDeg` about the vertical.
function cameraOf(shot: Shot): { position: Vec; target: Vec; dir: Vec } {
  const n = copyNormal(POSE, SPEC, 0);
  const azimuth = Math.atan2(n[0], n[2]) + ((shot.azimuthDeg ?? 0) * Math.PI) / 180;
  const pitch = shot.pitchRad ?? PITCH_RAD;
  const dir: Vec = [
    Math.sin(azimuth) * Math.cos(pitch),
    Math.sin(pitch),
    Math.cos(azimuth) * Math.cos(pitch),
  ];
  const centre = (SPEC.copies[0].centreDeg * Math.PI) / 180;
  const target = apply(
    POSE,
    SPEC.radiusM * Math.sin(centre),
    (SPEC.yMinM + SPEC.yMaxM) / 2,
    SPEC.radiusM * Math.cos(centre),
  );
  const d = shot.distanceM ?? DISTANCE_M;
  return {
    position: [target[0] + dir[0] * d, target[1] + dir[1] * d, target[2] + dir[2] * d],
    target,
    dir,
  };
}

const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));

// Set while the real pack's character is drawn in the place of the stand-in rim.
let realPack = false;

async function shoot(page: Page, shot: Shot) {
  const { position, target } = cameraOf(shot);
  const out = (await page.evaluate(
    (request) =>
      (
        (window as unknown as Win).__stansworld?.characters as unknown as {
          renderBand(r: unknown): Promise<unknown>;
        }
      ).renderBand(request),
    {
      spec: shot.spec ?? SPEC,
      matrix: [...POSE],
      position,
      target,
      scale: shot.scale ?? 0.75,
      crop: 384,
      night: shot.night ?? 0,
      blankText: shot.blankText ?? false,
      noRim: shot.noRim ?? false,
      pack: realPack
        ? {
            url: '/__bandreal__/characters/cosmonaut.gltf',
            clip: BAND_POSE.clip,
            seconds: BAND_POSE.seconds,
          }
        : undefined,
    },
  )) as RenderedBand;
  const image = {
    width: out.width,
    height: out.height,
    ink: bytes(out.ink),
    strip: bytes(out.strip),
    lit: bytes(out.lit),
  };
  return { image, measure: measureBand(image) };
}

// The printed line of a measure: each value, its limit and its margin over it.
function line(label: string, m: BandMeasure, limits: BandLimits): string {
  const margin = (v: number, floor: number) => `${(((v - floor) / floor) * 100).toFixed(0)}%`;
  return (
    `${label}: height ${m.heightPx.toFixed(1)} px (limit ${limits.heightPx}, ${margin(m.heightPx, limits.heightPx)}), ` +
    `pitch ${m.pitchPx.toFixed(2)} px (limit ${limits.pitchPx}, ${margin(m.pitchPx, limits.pitchPx)}), ` +
    `contrast ${m.contrast.toFixed(2)} (limit ${limits.contrast}, ${margin(m.contrast, limits.contrast)}), ink ${m.inkPx} px, angle ${m.angleDeg.toFixed(0)}`
  );
}

function sheet(name: string, image: { width: number; height: number; lit: Uint8Array }): void {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.lit);
  writeFileSync(
    path.join(EVIDENCE, `${realPack ? 'real' : 'synthetic'}-${name}.png`),
    PNG.sync.write(png),
  );
}

// One player for the whole file: the world holds few, and the band needs only a scene.
let shared: { context: BrowserContext; page: Page; problems: string[] } | undefined;

async function withWorld<T>(browser: Browser, body: (page: Page) => Promise<T>): Promise<T> {
  if (shared) return body(shared.page);
  const name = `band${Date.now() % 100000}`;
  const context: BrowserContext = await browser.newContext();
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto('/');
  await expect(page.locator('[data-role=roster]')).toBeAttached();
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'New character' }).click();
  const row = page
    .locator('[data-character]')
    .filter({ has: page.locator('[data-role=name]', { hasText: new RegExp(`^${name}$`) }) });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Enter world' }).click();
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => (window as unknown as Win).__stansworld?.snapshot().state)) ??
        '',
      POLL,
    )
    .toBe('world');
  await page.evaluate(() => {
    setInterval(() => window.dispatchEvent(new MouseEvent('mousedown')), 300);
  });
  shared = { context, page, problems };
  return body(page);
}

// The limits. Height: the plan's 6 px. Contrast: WCAG 3:1 for large text. Pitch: between the good
// view (4.16 px at 6 m, scale 0.75; 39 % over) and the two bad ones that still have a readable height
// (3 cm letters 2.13 px, an up-facing copy 1.89 px; the limit is 41 % over the worse of them).
// Cone: a player within 30 degrees of the copy's facing, each side, can read it (measured 95).
const LIMITS: BandLimits = { heightPx: HEIGHT_FLOOR_PX, pitchPx: 3, contrast: CONTRAST_FLOOR };
const CONE_MIN_DEG = 60;

const judge = (label: string, measure: BandMeasure) => judgeBand(measure, LIMITS, label);

const SMALL: BandSpec = {
  ...SPEC,
  letterHeightM: 0.03,
  cellWidthM: 0.0163,
  gapM: 0.003,
  strokeM: 0.0044,
};
// Each control changes one thing about the band or the view; the same `shoot` and `judge` as the gate.
const CONTROLS: Record<string, Shot> = {
  'letters 3 cm high': { spec: SMALL },
  'text not drawn': { blankText: true },
  'copy facing up': { spec: { ...SPEC, copies: [{ centreDeg: 270 }] } },
  'copy on the face side': { spec: { ...SPEC, copies: [{ centreDeg: 0 }] } },
  'band 14 mm inside the rim': { spec: { ...SPEC, radiusM: 0.175 } },
  'ink the colour of the backing': { spec: { ...SPEC, ink: SPEC.backing } },
};

test.afterAll(async () => {
  const problems = shared?.problems ?? [];
  await shared?.context.close();
  shared = undefined;
  expect(problems).toEqual([]);
});

// The real pack: a build directory's `out` is served to the page under /__bandreal__/ and the
// cosmonaut is drawn, in the first frame of `sleep`, instead of the stand-in rim.
const REAL_DIR = process.env.BAND_REAL_DIR;
const CONTENT_TYPES: Record<string, string> = {
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
};

async function serveReal(page: Page, dir: string): Promise<void> {
  await page.route('**/__bandreal__/**', async (route) => {
    const rest = decodeURIComponent(
      new URL(route.request().url()).pathname.split('/__bandreal__/')[1],
    );
    const file = path.join(dir, 'out', rest);
    if (!file.startsWith(path.join(dir, 'out'))) return route.abort();
    return route.fulfill({
      body: readFileSync(file),
      contentType: CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
    });
  });
}

function suite(title: string, dir: string | undefined): void {
  test.describe(title, () => {
    test.beforeAll(async ({ browser }) => {
      await withWorld(browser, async (page) => {
        realPack = !!dir;
        if (dir) await serveReal(page, dir);
      });
    });

    test('the copy-facing camera reads at both scales, by day and by night', async ({
      browser,
    }) => {
      test.setTimeout(120_000);
      await withWorld(browser, async (page) => {
        for (const scale of [0.75, 1]) {
          for (const night of [0, 1]) {
            const { image, measure } = await shoot(page, { scale, night });
            sheet(`facing-s${scale}-n${night}`, image);
            const label = `copy-facing 6 m scale ${scale} ${night ? 'night' : 'day'}`;
            console.log(line(label, measure, LIMITS));
            expect(judge(label, measure), label).toEqual([]);
          }
        }
      });
    });

    test('the legibility cone, round the copy in 5 degree steps, and the distance at the height floor', async ({
      browser,
    }) => {
      test.setTimeout(180_000);
      await withWorld(browser, async (page) => {
        const scan = [];
        for (let azimuthDeg = 0; azimuthDeg < 360; azimuthDeg += 5) {
          scan.push({ azimuthDeg, measure: (await shoot(page, { azimuthDeg })).measure });
        }
        const cone = legibleCone(scan, LIMITS);
        console.log(
          `cone: ${cone.fromDeg} to ${cone.toDeg} degrees, ${cone.widthDeg} wide (limit ${CONE_MIN_DEG}, ` +
            `${(((cone.widthDeg - CONE_MIN_DEG) / CONE_MIN_DEG) * 100).toFixed(0)}%)`,
        );
        console.log(
          `strip of the scan: ${scan.map((p) => `${p.azimuthDeg}:${p.measure.heightPx.toFixed(1)}`).join(' ')}`,
        );
        const facing = scan[0].measure;
        console.log(
          `height ${facing.heightPx.toFixed(1)} px at 6 m, scale 0.75: falls to ${HEIGHT_FLOOR_PX} px at ` +
            `${distanceAtFloor(facing.heightPx, DISTANCE_M, HEIGHT_FLOOR_PX).toFixed(1)} m`,
        );
        expect(cone.widthDeg).toBeGreaterThanOrEqual(CONE_MIN_DEG);
        // The control: the same cone of a band that cannot be read is nothing.
        const small = [];
        for (let azimuthDeg = 0; azimuthDeg < 360; azimuthDeg += 5) {
          small.push({
            azimuthDeg,
            measure: (await shoot(page, { azimuthDeg, spec: SMALL })).measure,
          });
        }
        expect(legibleCone(small, LIMITS).widthDeg).toBeLessThan(CONE_MIN_DEG);
      });
    });

    test('every control is caught by the same judgement, and the good view is not', async ({
      browser,
    }) => {
      test.setTimeout(120_000);
      await withWorld(browser, async (page) => {
        const good = await shoot(page, {});
        expect(judge('good', good.measure)).toEqual([]);
        for (const [name, shot] of Object.entries(CONTROLS)) {
          const { image, measure } = await shoot(page, shot);
          sheet(`control-${name.replaceAll(' ', '-')}`, image);
          console.log(line(name, measure, LIMITS));
          expect(judge(name, measure), name).not.toEqual([]);
        }
        // The blank band is also a different picture from the lettered one (the render is sensitive to the text).
        const blank = await shoot(page, { blankText: true });
        let differing = 0;
        for (let i = 0; i < good.image.lit.length; i += 4) {
          if (
            good.image.lit[i] !== blank.image.lit[i] ||
            good.image.lit[i + 1] !== blank.image.lit[i + 1]
          ) {
            differing++;
          }
        }
        expect(differing).toBeGreaterThan(50);
      });
    });
    test('evidence sheets: 6, 3 and 1.5 m by day and night, and the face side at 3 and 6 m', async ({
      browser,
    }) => {
      test.skip(!EVIDENCE, 'BAND_EVIDENCE names no output directory');
      test.setTimeout(120_000);
      await withWorld(browser, async (page) => {
        for (const distanceM of [6, 3, 1.5]) {
          for (const night of [0, 1]) {
            const { image } = await shoot(page, { distanceM, night });
            sheet(`distance-${distanceM}m-${night ? 'night' : 'day'}`, image);
          }
        }
        for (const distanceM of [3, 6]) {
          const { image, measure } = await shoot(page, {
            distanceM,
            spec: { ...SPEC, copies: [{ centreDeg: 0 }] },
          });
          sheet(`face-side-${distanceM}m`, image);
          expect(measure.inkPx, `face side at ${distanceM} m`).toBe(0);
        }
      });
    });
  });
}

suite('synthetic rim', undefined);
if (REAL_DIR) suite('real pack', REAL_DIR);
