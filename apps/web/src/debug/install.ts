import type { App } from '../app';
import type { DrawnBody, RenderCounters } from '../render';
import type { CharacterHooks } from '../render/character-runtime/hooks';
import { snapshot, type Snapshot } from './snapshot';

export interface RenderDebug {
  counters(): RenderCounters | undefined;
  setCameraYaw(rad: number): void;
  project(x: number, y: number, z: number): { x: number; y: number; front: boolean } | undefined;
  pixelAt(cssX: number, cssY: number): [number, number, number, number] | null;
  bodies(): DrawnBody[];
}

declare global {
  interface Window {
    __stansworld?: {
      snapshot(): Snapshot;
      render: RenderDebug;
      characters: CharacterHooks;
    };
  }
}

// Every hook of the character runtime, by name. Each one loads the runtime on its first call
// and then forwards, so the page pays for nothing until a test asks.
const CHARACTER_HOOKS = [
  'spawnCharacter',
  'setCharacterBand',
  'playCharacter',
  'seekCharacter',
  'advanceCharacter',
  'freezeCharacter',
  'jointWorld',
  'jointRotation',
  'disposeCharacter',
  'disposeAllCharacters',
  'characterLedger',
  'addLedgerBytes',
  'captureRegion',
  'diffRegion',
  'bindSphereOf',
  'renderBand',
] as const;

function characterHooks(app: App): CharacterHooks {
  const forward =
    (name: string) =>
    async (...args: unknown[]) => {
      const scene = app.scene();
      if (!scene?.debug) throw new Error('there is no scene to run a character in');
      const hooks = (await scene.debug.characters()) as unknown as Record<
        string,
        (...a: unknown[]) => unknown
      >;
      return hooks[name](...args);
    };
  return Object.fromEntries(
    CHARACTER_HOOKS.map((n) => [n, forward(n)]),
  ) as unknown as CharacterHooks;
}

// Development and test builds only; `main.ts` calls it behind `import.meta.env.DEV`.
export function installDebug(app: App, win: Window): void {
  win.__stansworld = {
    characters: characterHooks(app),
    render: {
      counters: () => app.scene()?.counters(),
      setCameraYaw: (rad) => app.scene()?.debug?.setCameraYaw(rad),
      project: (x, y, z) => app.scene()?.debug?.screenPointOf(x, y, z),
      pixelAt: (cssX, cssY) => app.scene()?.debug?.pixelAt(cssX, cssY) ?? null,
      bodies: () => app.scene()?.debug?.drawnBodies() ?? [],
    },
    snapshot: () =>
      snapshot({
        state: app.net.state,
        slot: app.net.slot,
        own:
          app.net.state.kind === 'world'
            ? {
                x: app.net.player.x,
                z: app.net.player.z,
                heading: app.net.player.heading,
                state: app.net.player.state,
              }
            : undefined,
        remotes: app.remotes(),
        sleepers: app.net.view.sleepers(),
        profileName: (id) => app.net.view.profiles.get(id)?.name,
        profiles: app.net.view.profiles.all(),
        counters: app.counters,
      }),
  };
}
