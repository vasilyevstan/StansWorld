import type { WebGLRenderer } from 'three';
import { toScene } from '../space';
import type { BandRender, BandRenderRequest } from './bandProbe';
import type { CharacterInstance } from './instance';
import type { Band } from './plan';
import type { CharacterRuntime, RuntimeStats } from './index';
import { CharacterRuntimeError } from './errors';

type Vec3 = [number, number, number];

export interface SpawnRequest {
  pack: string;
  band: Band;
  // A world position (the world's axes, not the scene's).
  at: { x: number; y: number; z: number };
  parts?: string[];
  merge?: boolean;
  culled?: boolean;
}

export interface LedgerReport extends Omit<RuntimeStats, 'entries'> {
  entries: { url: string; format: string; bytes: number }[];
}

// What the scene lends the hooks: a region of the drawing buffer, kept and compared.
export interface RegionProbe {
  captureRegion(x: number, y: number, w: number, h: number): void;
  diffRegion(): number;
  sphereInFrustum(x: number, y: number, z: number, radius: number): boolean;
  renderer?(): WebGLRenderer;
}

// The hooks the end-to-end tests drive the runtime with. Development and test builds only: the
// scene reaches this module only behind the guard `main.ts` uses, so a production build has none
// of it. Every hook is async because the runtime is loaded when the first one is called.
export interface CharacterHooks {
  spawnCharacter(request: SpawnRequest): Promise<number>;
  setCharacterBand(id: number, band: Band): Promise<void>;
  playCharacter(id: number, clip: string, fadeS: number): Promise<void>;
  seekCharacter(id: number, clip: string, seconds: number): Promise<void>;
  advanceCharacter(id: number, seconds: number): Promise<void>;
  freezeCharacter(id: number, on: boolean): Promise<void>;
  jointWorld(id: number, joint?: string): Promise<Record<string, Vec3>>;
  jointRotation(id: number, joint: string): Promise<[number, number, number, number]>;
  disposeCharacter(id: number): Promise<void>;
  disposeAllCharacters(): Promise<void>;
  characterLedger(): Promise<LedgerReport>;
  addLedgerBytes(bytes: number): Promise<void>;
  captureRegion(x: number, y: number, w: number, h: number): Promise<void>;
  diffRegion(): Promise<number>;
  bindSphereOf(
    id: number,
  ): Promise<{ x: number; y: number; z: number; radius: number; inFrustum: boolean }>;
  renderBand(request: BandRenderRequest): Promise<BandRender>;
}

export function createHooks(runtime: CharacterRuntime, probe: RegionProbe): CharacterHooks {
  // Disposed instances stay in the table, so using one is the typed error and not a missing id.
  const table = new Map<number, CharacterInstance>();
  let next = 1;
  const get = (id: number): CharacterInstance => {
    const instance = table.get(id);
    if (!instance) throw new CharacterRuntimeError('unknown-part', `no character with id ${id}`);
    return instance;
  };
  return {
    async spawnCharacter(request) {
      const instance = await runtime.spawn(request.pack, {
        band: request.band,
        parts: request.parts,
        merge: request.merge,
        culled: request.culled,
      });
      const [x, y, z] = toScene(request.at.x, request.at.y, request.at.z).toArray();
      instance.root.position.set(x, y, z);
      const id = next++;
      table.set(id, instance);
      return id;
    },
    async setCharacterBand(id, band) {
      get(id).setBand(band);
    },
    async playCharacter(id, clip, fadeS) {
      get(id).play(clip, fadeS);
    },
    async seekCharacter(id, clip, seconds) {
      get(id).seekTo(clip, seconds);
    },
    async advanceCharacter(id, seconds) {
      get(id).update(seconds);
    },
    async freezeCharacter(id, on) {
      get(id).setTimeScale(on ? 0 : 1);
    },
    async jointWorld(id, joint) {
      return get(id).jointPositions(joint);
    },
    async jointRotation(id, joint) {
      return get(id).jointQuaternion(joint);
    },
    async disposeCharacter(id) {
      await get(id).dispose();
    },
    async disposeAllCharacters() {
      for (const instance of table.values()) await instance.dispose();
    },
    async characterLedger() {
      const stats = runtime.stats();
      return { ...stats, entries: stats.entries.map((e) => ({ ...e, url: e.key })) };
    },
    async addLedgerBytes(bytes) {
      runtime.ledger.addExtra(bytes);
    },
    async captureRegion(x, y, w, h) {
      probe.captureRegion(x, y, w, h);
    },
    async diffRegion() {
      return probe.diffRegion();
    },
    async renderBand(request) {
      const renderer = probe.renderer?.();
      if (!renderer) throw new CharacterRuntimeError('unknown-part', 'the scene lends no renderer');
      const { renderBand } = await import('./bandProbe');
      return renderBand(renderer, request);
    },
    async bindSphereOf(id) {
      const s = get(id).cullingSphere();
      const [x, y, z] = toScene(s.center.x, s.center.y, s.center.z).toArray();
      // The hook reports world axes (what `project` takes); the camera's frustum is in scene axes.
      return {
        x,
        y,
        z,
        radius: s.radius,
        inFrustum: probe.sphereInFrustum(s.center.x, s.center.y, s.center.z, s.radius),
      };
    },
  };
}
