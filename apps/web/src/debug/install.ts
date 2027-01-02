import type { App } from '../app';
import type { DrawnBody, RenderCounters } from '../render';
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
    __stansworld?: { snapshot(): Snapshot; render: RenderDebug };
  }
}

// Development and test builds only; `main.ts` calls it behind `import.meta.env.DEV`.
export function installDebug(app: App, win: Window): void {
  win.__stansworld = {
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
