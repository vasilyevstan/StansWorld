import type { PerspectiveCamera } from 'three';
import { Vector3 } from 'three';
import {
  PLATE_ABOVE_LYING_M,
  PLATE_ABOVE_STANDING_M,
  PLATE_RANGE_M,
  SLEEPING_TEXT,
} from './constants';
import { fromScene, toScene } from './space';

export type PlateKind = 'awake' | 'sleeper' | 'marker';

// What a plate says and where it hangs, before the camera decides whether it is shown.
export interface PlateSource {
  key: string;
  kind: PlateKind;
  id: number;
  // World coordinates of the point the plate hangs from.
  x: number;
  y: number;
  z: number;
  // The name once the profile is known; for a marker, the count.
  name?: string;
  count?: number;
}

export const UNKNOWN_NAME = '…';

export function plateText(source: Pick<PlateSource, 'kind' | 'name' | 'count'>): string {
  if (source.kind === 'marker') return `+${source.count ?? 0} sleeping`;
  const name = source.name ?? UNKNOWN_NAME;
  return source.kind === 'sleeper' ? `${name}\n${SLEEPING_TEXT}` : name;
}

export const plateHeight = (lying: boolean): number =>
  lying ? PLATE_ABOVE_LYING_M : PLATE_ABOVE_STANDING_M;

export interface ScreenPlate {
  source: PlateSource;
  text: string;
  // CSS pixels from the top left of the canvas.
  x: number;
  y: number;
}

const scratch = new Vector3();
const inView = new Vector3();

// Where a world point is on screen, in CSS pixels. `front` is "in front of the camera plane" (the
// view-space z is negative), wherever along the view the point is, even past the far plane; `inside`
// is the part that is drawn: in front, between the near and far planes, and within the screen.
export function projectToScreen(
  camera: PerspectiveCamera,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
): { x: number; y: number; front: boolean; inside: boolean } {
  toScene(x, y, z, scratch);
  const front = inView.copy(scratch).applyMatrix4(camera.matrixWorldInverse).z < 0;
  scratch.project(camera);
  return {
    x: ((scratch.x + 1) / 2) * width,
    y: ((1 - scratch.y) / 2) * height,
    front,
    inside:
      front &&
      scratch.z > -1 &&
      scratch.z < 1 &&
      Math.abs(scratch.x) <= 1 &&
      Math.abs(scratch.y) <= 1,
  };
}

// The plates to show: those in front of the camera, inside the canvas, and within their range of
// it (by ground distance from the camera).
export function placePlates(
  sources: readonly PlateSource[],
  camera: PerspectiveCamera,
  width: number,
  height: number,
): ScreenPlate[] {
  const out: ScreenPlate[] = [];
  camera.updateMatrixWorld();
  const eye = fromScene(camera.position);
  for (const source of sources) {
    const dx = source.x - eye.x;
    const dz = source.z - eye.z;
    if (Math.hypot(dx, dz) > PLATE_RANGE_M[source.kind]) continue;
    const at = projectToScreen(camera, source.x, source.y, source.z, width, height);
    if (!at.inside) continue;
    out.push({ source, text: plateText(source), x: at.x, y: at.y });
  }
  return out;
}

// The slice of an element the pool uses, so it is tested without a DOM.
export interface PlateElement {
  textContent: string | null;
  hidden: boolean;
  dataset: Record<string, string | undefined>;
  style: { transform: string };
}

export interface PlateHost {
  create(): PlateElement;
}

// A pool of plate elements: one per plate shown, reused, the rest hidden.
export class PlatePool {
  readonly elements: PlateElement[] = [];

  constructor(private readonly host: PlateHost) {}

  update(plates: readonly ScreenPlate[]): void {
    plates.forEach((plate, i) => {
      let el = this.elements[i];
      if (!el) {
        el = this.host.create();
        this.elements.push(el);
      }
      el.hidden = false;
      el.textContent = plate.text;
      el.dataset.plate = plate.source.kind;
      el.dataset.id = String(plate.source.id);
      el.style.transform = `translate(${plate.x.toFixed(1)}px, ${plate.y.toFixed(1)}px) translate(-50%, -100%)`;
    });
    for (let i = plates.length; i < this.elements.length; i++) {
      this.elements[i].hidden = true;
      this.elements[i].dataset.plate = '';
    }
  }

  get shown(): number {
    return this.elements.filter((e) => !e.hidden).length;
  }
}
