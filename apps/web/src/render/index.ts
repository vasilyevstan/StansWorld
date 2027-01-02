import { Frustum, Group, Matrix4, Sphere, Vector3, type InstancedMesh, WebGLRenderer } from 'three';
import { groundY, type World } from '@stansworld/world';
import { fixtureProps, decksToProps, type Prop } from '../world/props';
import type { CharacterRuntime } from './character-runtime';
import type { CharacterHooks } from './character-runtime/hooks';
import type { TextureTier } from './character-runtime/tier';
import {
  PlaceholderCharacters,
  type BodyPose,
  type CharacterLayer,
  type CharacterProfile,
} from './characters';
import { SKY_HEX } from './constants';
import { planFrame, type CrowdRemote, type CrowdSleeper } from './crowd';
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
  remotes: readonly CrowdRemote[];
  sleepers: readonly CrowdSleeper[];
  overflow: ReadonlyMap<number, number>;
  // The ids to draw, in the order the net layer wants their profiles: the one place that decides.
  wanted: readonly number[];
  profile(id: number): CharacterProfile | undefined;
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
  // What the character runtime holds on the GPU: the distinct texture formats (joined by "+"),
  // their bytes, and how many textures. Empty until a pack has loaded.
  textureFormat: string;
  textureBytes: number;
  textureCount: number;
  camera: { yaw: number; pitch: number; distance: number; x: number; y: number; z: number };
}

export interface SceneOptions {
  win: Window & typeof globalThis;
  canvas: HTMLCanvasElement;
  plates: HTMLElement;
  world: World;
  characters?: CharacterLayer;
  // The device's texture tier; what the character textures may add up to. `high` when absent.
  textureTier?: TextureTier;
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
function collectDrawnBodies(layer: Group): DrawnBody[] {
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
  // The character runtime, loaded on the first call (its own chunk, with its decoders).
  loadCharacterRuntime(): Promise<CharacterRuntime>;
  debug?: {
    setCameraYaw(rad: number): void;
    pixelAt(cssX: number, cssY: number): [number, number, number, number] | null;
    drawnBodies(): DrawnBody[];
    screenPointOf(x: number, y: number, z: number): { x: number; y: number; front: boolean };
    // Keeps a region of the drawing buffer (CSS pixels); `diffRegion` counts the pixels of the
    // same region that differ now.
    captureRegion(cssX: number, cssY: number, w: number, h: number): void;
    diffRegion(): number;
    // Whether a sphere (scene axes) touches the camera's frustum, by three's own Frustum.
    sphereInFrustum(x: number, y: number, z: number, radius: number): boolean;
    characters(): Promise<CharacterHooks>;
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
  const characterParent = new Group();
  characterParent.name = 'character-runtime';
  scenery.scene.add(characterParent);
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
  let disposed = false;
  let halted = false;
  let alertEl: HTMLElement | undefined;
  let runtime: CharacterRuntime | undefined;
  let runtimeLoad: Promise<CharacterRuntime> | undefined;
  let hooks: Promise<CharacterHooks> | undefined;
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
  // Sized when it becomes active, and while it is; an inactive scene leaves the canvas alone.
  const onResize = (): void => {
    if (active) resize();
  };
  win.addEventListener('resize', onResize);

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

  // Shown when the character textures do not fit the device's tier; the scene stops drawing.
  const halt = (message: string): void => {
    halted = true;
    const el = win.document.createElement('div');
    el.setAttribute('role', 'alert');
    el.textContent = message;
    el.style.cssText =
      'position:fixed;left:0;right:0;top:0;padding:12px 16px;background:#7a1f1f;color:#fff;z-index:10';
    win.document.body.appendChild(el);
    alertEl = el;
    pool.update([]);
  };

  // The drawing buffer is cleared after it is shown, so a region is drawn and read in one task.
  const regionOf = (cssX: number, cssY: number, w: number, h: number) => {
    const gl = renderer.getContext();
    const sx = gl.drawingBufferWidth / width;
    const sy = gl.drawingBufferHeight / height;
    const bw = Math.max(1, Math.round(w * sx));
    const bh = Math.max(1, Math.round(h * sy));
    return {
      x: Math.round(cssX * sx),
      y: gl.drawingBufferHeight - Math.round(cssY * sy) - bh,
      w: bw,
      h: bh,
    };
  };
  const readRegion = (r: { x: number; y: number; w: number; h: number }): Uint8Array => {
    render();
    const out = new Uint8Array(r.w * r.h * 4);
    const gl = renderer.getContext();
    gl.readPixels(r.x, r.y, r.w, r.h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return out;
  };
  let kept: { region: ReturnType<typeof regionOf>; pixels: Uint8Array } | undefined;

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
        name: f.profile(b.id)?.name,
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
      if (!active || halted) return;
      const started = win.performance.now();
      runtime?.update(f.dtMs / 1000);
      const verdict = runtime?.verdict();
      if (verdict && !verdict.ok) {
        halt(verdict.message);
        return;
      }
      if (!f.own) {
        renderer.info.reset();
        renderer.clear();
        pool.update([]);
        return;
      }
      lastOwn = f.own;
      const state = rig.follow(f.own.x, f.own.z, obstacles);
      const {
        frame: characterFrame,
        bodies,
        plan,
      } = planFrame({
        own: f.own,
        ownId: f.ownId,
        wanted: f.wanted,
        remotes: f.remotes,
        sleepers: f.sleepers,
        overflow: f.overflow,
        profile: f.profile,
        groundAt: obstacles.groundAt,
      });
      characters.update(characterFrame);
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
        textureFormat: runtime?.ledger.format ?? '',
        textureBytes: runtime?.ledger.totalBytes ?? 0,
        textureCount: runtime?.ledger.count ?? 0,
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
      const was = active;
      active = value;
      canvas.hidden = !value;
      options.plates.hidden = !value;
      if (value && !was) resize();
      if (!value) {
        pool.update([]);
        if (locked()) win.document.exitPointerLock();
      }
    },
    counters: () => ({ ...last, framesRendered, drawCallsTotal }),
    loadCharacterRuntime() {
      runtimeLoad ??= import('./character-runtime').then((m) => {
        if (disposed) throw new Error('the scene is disposed');
        runtime = m.createCharacterRuntime({
          renderer,
          parent: characterParent,
          tier: options.textureTier ?? 'high',
          baseUrl: import.meta.env.BASE_URL,
        });
        return runtime;
      });
      return runtimeLoad;
    },
    // Test hooks: absent from a production build (the guard is the one `main.ts` uses).
    debug:
      import.meta.env.DEV && import.meta.env.MODE !== 'production'
        ? {
            setCameraYaw: (yaw) => rig.setYaw(yaw),
            drawnBodies: () => collectDrawnBodies(characters.object),
            screenPointOf(x, y, z) {
              const p = projectToScreen(rig.camera, x, y, z, width, height);
              return { x: p.x, y: p.y, front: p.front };
            },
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
            captureRegion(cssX, cssY, w, h) {
              if (!active || !lastOwn) return;
              const region = regionOf(cssX, cssY, w, h);
              kept = { region, pixels: readRegion(region) };
            },
            diffRegion() {
              if (!active || !lastOwn || !kept) return 0;
              const now = readRegion(kept.region);
              let differing = 0;
              for (let i = 0; i < now.length; i += 4)
                if (
                  now[i] !== kept.pixels[i] ||
                  now[i + 1] !== kept.pixels[i + 1] ||
                  now[i + 2] !== kept.pixels[i + 2]
                )
                  differing++;
              return differing;
            },
            sphereInFrustum(x, y, z, radius) {
              rig.camera.updateMatrixWorld(true);
              const frustum = new Frustum().setFromProjectionMatrix(
                new Matrix4().multiplyMatrices(
                  rig.camera.projectionMatrix,
                  rig.camera.matrixWorldInverse,
                ),
              );
              return frustum.intersectsSphere(new Sphere(new Vector3(x, y, z), radius));
            },
            characters() {
              hooks ??= Promise.all([
                import('./character-runtime/hooks'),
                scene.loadCharacterRuntime(),
              ]).then(([m, rt]) =>
                m.createHooks(rt, {
                  captureRegion: (x, y, w, h) => scene.debug?.captureRegion(x, y, w, h),
                  diffRegion: () => scene.debug?.diffRegion() ?? 0,
                  sphereInFrustum: (x, y, z, r) => scene.debug?.sphereInFrustum(x, y, z, r) ?? true,
                  renderer: () => renderer,
                }),
              );
              return hooks;
            },
          }
        : undefined,
    dispose() {
      disposed = true;
      alertEl?.remove();
      void runtime?.dispose();
      win.removeEventListener('resize', onResize);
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
    textureFormat: '',
    textureBytes: 0,
    textureCount: 0,
    camera: { yaw: 0, pitch: 0, distance: 0, x: 0, y: 0, z: 0 },
  };
}
