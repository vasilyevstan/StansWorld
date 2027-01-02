import { PerspectiveCamera } from 'three';
import { describe, expect, it } from 'vitest';
import { PLATE_RANGE_M } from './constants';
import {
  PlatePool,
  UNKNOWN_NAME,
  placePlates,
  plateHeight,
  plateText,
  projectToScreen,
  type PlateElement,
  type PlateSource,
} from './nameplates';
import { toScene } from './space';

function camera(): PerspectiveCamera {
  const c = new PerspectiveCamera(60, 16 / 9, 0.1, 360);
  toScene(100, 3, 100, c.position);
  c.lookAt(toScene(100, 3, 200));
  c.updateMatrixWorld(true);
  return c;
}

const source = (over: Partial<PlateSource>): PlateSource => ({
  key: 'a1',
  kind: 'awake',
  id: 1,
  x: 100,
  y: 3,
  z: 120,
  name: 'Ada',
  ...over,
});

describe('plate text', () => {
  it('shows the name of an awake player, and an ellipsis until the profile is known', () => {
    expect(plateText({ kind: 'awake', name: 'Ada' })).toBe('Ada');
    expect(plateText({ kind: 'awake' })).toBe(UNKNOWN_NAME);
  });

  it('adds the sleeping line for a sleeper', () => {
    expect(plateText({ kind: 'sleeper', name: 'Boris' })).toBe('Boris\nSLEEPING · zzz');
    expect(plateText({ kind: 'sleeper' })).toBe(`${UNKNOWN_NAME}\nSLEEPING · zzz`);
  });

  it('counts for a marker', () => {
    expect(plateText({ kind: 'marker', count: 17 })).toBe('+17 sleeping');
  });

  it('hangs lower over a body lying down', () => {
    expect(plateHeight(true)).toBeLessThan(plateHeight(false));
  });
});

describe('placing plates', () => {
  const W = 1280;
  const H = 720;

  it('projects a point ahead to the middle of the screen, and +x to the right', () => {
    const c = camera();
    const mid = projectToScreen(c, 100, 3, 120, W, H);
    expect(mid.x).toBeCloseTo(W / 2, 3);
    expect(mid.y).toBeCloseTo(H / 2, 3);
    expect(projectToScreen(c, 105, 3, 120, W, H).x).toBeGreaterThan(W / 2);
    expect(projectToScreen(c, 100, 5, 120, W, H).y).toBeLessThan(H / 2);
  });

  it('says a point is in front of the camera plane wherever it is along the view', () => {
    const c = camera();
    // 400 m straight ahead is past the 360 m far plane: in front, but not on screen
    const far = projectToScreen(c, 100, 3, 500, W, H);
    expect(far.front).toBe(true);
    expect(far.inside).toBe(false);
    // 0.05 m ahead of the eye is between the camera and the 0.1 m near plane
    const close = projectToScreen(c, 100, 3, 100.05, W, H);
    expect(close.front).toBe(true);
    expect(close.inside).toBe(false);
    // behind the camera
    const behind = projectToScreen(c, 100, 3, 80, W, H);
    expect(behind.front).toBe(false);
    expect(behind.inside).toBe(false);
    // on screen: in front and inside
    const seen = projectToScreen(c, 100, 3, 120, W, H);
    expect(seen.front).toBe(true);
    expect(seen.inside).toBe(true);
  });

  it('shows a plate in front, in range', () => {
    const [p] = placePlates([source({})], camera(), W, H);
    expect(p.text).toBe('Ada');
    expect(p.x).toBeCloseTo(W / 2, 3);
  });

  it('hides a plate behind the camera', () => {
    expect(placePlates([source({ z: 80 })], camera(), W, H)).toEqual([]);
  });

  it('hides a plate off the screen', () => {
    expect(placePlates([source({ x: 160, z: 110 })], camera(), W, H)).toEqual([]);
  });

  it('hides a plate above or below the screen', () => {
    // 20 m ahead of a camera with a 60 degree vertical field the screen is 23 m tall
    expect(placePlates([source({ y: 3 + 30, z: 120 })], camera(), W, H)).toEqual([]);
    expect(placePlates([source({ y: 3 - 30, z: 120 })], camera(), W, H)).toEqual([]);
    expect(placePlates([source({ y: 3 + 5, z: 120 })], camera(), W, H)).toHaveLength(1);
  });

  it('shows a plate at exactly its range, and not a hair beyond it', () => {
    const c = camera();
    const at = (kind: PlateSource['kind'], d: number) =>
      placePlates([source({ kind, z: 100 + d, name: 'x' })], c, W, H).length;
    expect(at('awake', 64)).toBe(1);
    expect(at('awake', 64.001)).toBe(0);
    expect(at('sleeper', 32)).toBe(1);
    expect(at('sleeper', 32.001)).toBe(0);
    expect(at('marker', 128)).toBe(1);
    expect(at('marker', 128.001)).toBe(0);
  });

  it('hides a plate beyond its range, by kind', () => {
    const c = camera();
    const far = (kind: PlateSource['kind'], d: number) =>
      placePlates([source({ kind, z: 100 + d, name: 'x' })], c, W, H).length;
    expect(far('awake', PLATE_RANGE_M.awake - 1)).toBe(1);
    expect(far('awake', PLATE_RANGE_M.awake + 1)).toBe(0);
    expect(far('sleeper', PLATE_RANGE_M.sleeper - 1)).toBe(1);
    expect(far('sleeper', PLATE_RANGE_M.sleeper + 1)).toBe(0);
    expect(far('marker', PLATE_RANGE_M.marker - 1)).toBe(1);
    expect(far('marker', PLATE_RANGE_M.marker + 1)).toBe(0);
  });
});

function fakeElement(): PlateElement {
  return { textContent: '', hidden: false, dataset: {}, style: { transform: '' } };
}

describe('the plate pool', () => {
  it('reuses elements, writes text and data, and hides the unused', () => {
    let made = 0;
    const pool = new PlatePool({
      create: () => {
        made++;
        return fakeElement();
      },
    });
    const c = camera();
    const two = placePlates(
      [source({}), source({ id: 2, kind: 'sleeper', x: 102, z: 125 })],
      c,
      1280,
      720,
    );
    pool.update(two);
    expect(made).toBe(2);
    expect(pool.elements[1].textContent).toBe('Ada\nSLEEPING · zzz');
    expect(pool.elements[1].dataset).toMatchObject({ plate: 'sleeper', id: '2' });
    expect(pool.elements[0].style.transform).toContain('translate(');
    pool.update(placePlates([source({})], c, 1280, 720));
    expect(made).toBe(2);
    expect(pool.elements[1].hidden).toBe(true);
    expect(pool.shown).toBe(1);
    pool.update([]);
    expect(pool.shown).toBe(0);
  });

  it('shows a hidden element again when it is wanted, and clears its kind when it hides', () => {
    const pool = new PlatePool({ create: fakeElement });
    const c = camera();
    const one = placePlates([source({})], c, 1280, 720);
    pool.update(one);
    expect(pool.elements[0].hidden).toBe(false);
    expect(pool.elements[0].dataset.plate).toBe('awake');
    pool.update([]);
    expect(pool.elements[0].hidden).toBe(true);
    expect(pool.elements[0].dataset.plate).toBe('');
    pool.update(one);
    expect(pool.elements[0].hidden).toBe(false);
    expect(pool.elements[0].dataset.plate).toBe('awake');
    expect(pool.shown).toBe(1);
  });
});
