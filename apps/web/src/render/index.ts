import { type Group, type InstancedMesh, WebGLRenderer } from 'three';
import { groundY, type World } from '@stansworld/world';
import { AWAKE_DRAW_RANGE_M, DRAWN_SLEEPERS } from '../net/constants';
import { fixtureProps, decksToProps, type Prop } from '../world/props';
import { PlaceholderCharacters, type BodyPose, type CharacterLayer } from './characters';
import { SKY_HEX } from './constants';
import { planCrowd, type CrowdSleeper } from './crowd';
import {
  PlatePool,
  placePlates,
  plateHeight,
  projectToScreen,
  type PlateElement,
  type PlateSource,
} from './nameplates';
import { CameraRig } from './rig';
import { buildScenery } from './scenery';
import { FrameTimes } from './stats';
import { ChunkedTerrain } from './terrain';

export interface SceneFrame {
  dtMs: number;
  // The player's own pose, or undefined when there is none to draw yet (clear only).
  own: { x: number; z: number; heading: number; lying: boolean } | undefined;
  ownId: number | undefined;
  remotes: readonly { id: number; pose: { x: number; z: number; heading: number } }[];
  sleepers: readonly CrowdSleeper[];
  overflow: ReadonlyMap<number, number>;
  name(id: number): string | undefined;
}

export interface RenderCounters {
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  chunksDrawn: number;
  characters: number;
  sleepers: number;
  markers: number;
  ownLying: boolean;
  platesShown: number;
  cpuMedianMs: number;
  cpuP95Ms: number;
  framesRendered: number;
  drawCallsTotal: number;
  camera: { yaw: number; pitch: number; distance: number; x: number; y: number; z: number };
}

export interface SceneOptions {
  win: Window & typeof globalThis;
  canvas: HTMLCanvasElement;
  plates: HTMLElement;
  world: World;
  characters?: CharacterLayer;
}

export interface DrawnBody {
  mesh: string;
  // The world position of the instance and the scene-up component of its own up axis: 1 for a
  // body standing, 0 for one lying down.
  x: number;
  y: number;
  z: number;
  upY: number;
}

// What the characters layer has uploaded: the instance matrices of every visible instanced mesh.
function drawnBodies(layer: Group): DrawnBody[] {
  const out: DrawnBody[] = [];
  for (const child of layer.children) {
    const mesh = child as InstancedMesh;
    if (!mesh.visible || !mesh.isInstancedMesh) continue;
    const e = mesh.instanceMatrix.array;
    for (let i = 0; i < mesh.count; i++) {
      out.push({
        mesh: mesh.name,
        x: e[i * 16 + 12],
        y: e[i * 16 + 13],
        z: -e[i * 16 + 14],
        upY: e[i * 16 + 5],
      });
    }
  }
  return out;
}

export interface Scene {
  frame(frame: SceneFrame): void;
  yaw(): number;
  setActive(active: boolean): void;
  counters(): RenderCounters;
  project(x: number, y: number, z: number): { x: number; y: number; front: boolean };
  debug?: {
    setCameraYaw(rad: number): void;
    pixelAt(cssX: number, cssY: number): [number, number, number, number] | null;
    bodies(): DrawnBody[];
  };
  dispose(): void;
}

// The scene: the only module that owns a WebGL renderer. `createScene` is loaded on first entry
// to Loading, so the title costs none of it.
export function createScene(options: SceneOptions): Scene {
  const { win, canvas, world } = options;
  const renderer = new WebGLRenderer({
    canvas,
    antialias: false,
    powerPreference: 'high-performance',
  });
  renderer.setClearColor(SKY_HEX);
  renderer.info.autoReset = false;

  const props: Prop[] = [...decksToProps(world.decks), ...fixtureProps()];
  const scenery = buildScenery(props);
  const terrain = new ChunkedTerrain(world.terrain);
  const characters = options.characters ?? new PlaceholderCharacters();
  scenery.scene.add(terrain.object);
  scenery.scene.add(characters.object);
  const rig = new CameraRig();
  const obstacles = { props, groundAt: (x: number, z: number) => groundY(world, x, z) };
  const times = new FrameTimes(120);
  const pool = new PlatePool({
    create: () => {
      const el = win.document.createElement('div');
      el.className = 'plate';
      options.plates.appendChild(el);
      return el as unknown as PlateElement;
    },
  });

  let active = false;
  let width = 1;
  let height = 1;
  let framesRendered = 0;
  let drawCallsTotal = 0;
  let last: RenderCounters = emptyCounters();
  let lastOwn: SceneFrame['own'];

  const resize = (): void => {
    width = win.innerWidth;
    height = win.innerHeight;
    renderer.setPixelRatio(Math.min(win.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    rig.resize(width, height);
  };
  resize();
  win.addEventListener('resize', resize);

  const locked = (): boolean => win.document.pointerLockElement === canvas;
  const onMove = (e: MouseEvent): void => {
    if (locked()) rig.look(e.movementX, e.movementY);
  };
  const onWheel = (e: WheelEvent): void => {
    if (!active) return;
    e.preventDefault();
    rig.zoom(e.deltaY);
  };
  const onClick = (): void => {
    if (active && !locked()) void canvas.requestPointerLock?.();
  };
  win.document.addEventListener('mousemove', onMove);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('click', onClick);

  const render = (): void => {
    renderer.info.reset();
    renderer.render(scenery.scene, rig.camera);
  };

  const sourcesOf = (
    bodies: readonly BodyPose[],
    f: SceneFrame,
    markers: readonly { cell: number; x: number; z: number; count: number }[],
  ): PlateSource[] => {
    const out: PlateSource[] = [];
    for (const b of bodies) {
      if (b.id === f.ownId) continue;
      const y = groundY(world, b.x, b.z) + plateHeight(b.lying);
      out.push({
        key: `${b.lying ? 's' : 'a'}${b.id}`,
        kind: b.lying ? 'sleeper' : 'awake',
        id: b.id,
        x: b.x,
        y,
        z: b.z,
        name: f.name(b.id),
      });
    }
    for (const m of markers) {
      out.push({
        key: `m${m.cell}`,
        kind: 'marker',
        id: m.cell,
        x: m.x,
        y: groundY(world, m.x, m.z) + 1,
        z: m.z,
        count: m.count,
      });
    }
    return out;
  };

  const scene: Scene = {
    frame(f) {
      if (!active) return;
      const started = win.performance.now();
      if (!f.own) {
        renderer.info.reset();
        renderer.clear();
        pool.update([]);
        return;
      }
      lastOwn = f.own;
      const state = rig.follow(f.own.x, f.own.z, obstacles);
      const plan = planCrowd({
        sleepers: f.sleepers,
        overflow: f.overflow,
        x: f.own.x,
        z: f.own.z,
        excludeId: f.ownId,
        drawCount: DRAWN_SLEEPERS,
      });
      const bodies: BodyPose[] = [];
      if (f.ownId !== undefined) bodies.push({ id: f.ownId, ...f.own });
      for (const r of f.remotes) {
        if (Math.hypot(r.pose.x - f.own.x, r.pose.z - f.own.z) > AWAKE_DRAW_RANGE_M) continue;
        bodies.push({ id: r.id, x: r.pose.x, z: r.pose.z, heading: r.pose.heading, lying: false });
      }
      for (const s of plan.drawn) {
        bodies.push({ id: s.id, x: s.mx, z: s.mz, heading: s.heading, lying: true });
      }
      characters.update({ bodies, groundAt: obstacles.groundAt });
      const { drawn } = terrain.update(rig.camera);
      render();
      const plates = placePlates(sourcesOf(bodies, f, plan.markers), rig.camera, width, height);
      pool.update(plates);
      times.push(win.performance.now() - started);
      framesRendered++;
      drawCallsTotal += renderer.info.render.calls;
      last = {
        drawCalls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        geometries: renderer.info.memory.geometries,
        textures: renderer.info.memory.textures,
        chunksDrawn: drawn,
        characters: bodies.length,
        sleepers: plan.drawn.length,
        markers: plan.markers.length,
        ownLying: f.own.lying,
        platesShown: pool.shown,
        cpuMedianMs: times.median,
        cpuP95Ms: times.p95,
        framesRendered,
        drawCallsTotal,
        camera: {
          yaw: state.yaw,
          pitch: state.pitch,
          distance: state.distance,
          x: state.position.x,
          y: state.position.y,
          z: state.position.z,
        },
      };
    },
    yaw: () => rig.yaw,
    setActive(value) {
      active = value;
      canvas.hidden = !value;
      options.plates.hidden = !value;
      if (!value) {
        pool.update([]);
        if (locked()) win.document.exitPointerLock();
      }
    },
    counters: () => ({ ...last, framesRendered, drawCallsTotal }),
    project(x, y, z) {
      const p = projectToScreen(rig.camera, x, y, z, width, height);
      return { x: p.x, y: p.y, front: p.front };
    },
    // Test hooks: absent from a production build (the guard is the one `main.ts` uses).
    debug:
      import.meta.env.DEV && import.meta.env.MODE !== 'production'
        ? {
            setCameraYaw: (yaw) => rig.setYaw(yaw),
            bodies: () => drawnBodies(characters.object),
            pixelAt(cssX, cssY) {
              if (!active || !lastOwn) return null;
              // The drawing buffer is cleared after it is shown, so it is drawn and read in one task.
              render();
              const gl = renderer.getContext();
              const px = Math.round((cssX / width) * gl.drawingBufferWidth);
              const py =
                gl.drawingBufferHeight - 1 - Math.round((cssY / height) * gl.drawingBufferHeight);
              const out = new Uint8Array(4);
              gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
              return [out[0], out[1], out[2], out[3]];
            },
          }
        : undefined,
    dispose() {
      win.removeEventListener('resize', resize);
      win.document.removeEventListener('mousemove', onMove);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('click', onClick);
      terrain.dispose();
      characters.dispose();
      scenery.dispose();
      renderer.dispose();
    },
  };
  return scene;
}

function emptyCounters(): RenderCounters {
  return {
    drawCalls: 0,
    triangles: 0,
    geometries: 0,
    textures: 0,
    chunksDrawn: 0,
    characters: 0,
    sleepers: 0,
    markers: 0,
    ownLying: false,
    platesShown: 0,
    cpuMedianMs: 0,
    cpuP95Ms: 0,
    framesRendered: 0,
    drawCallsTotal: 0,
    camera: { yaw: 0, pitch: 0, distance: 0, x: 0, y: 0, z: 0 },
  };
}
