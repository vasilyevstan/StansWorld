import type { App } from '../app';
import { snapshot, type Snapshot } from './snapshot';

declare global {
  interface Window {
    __stansworld?: { snapshot(): Snapshot };
  }
}

// Development and test builds only; `main.ts` calls it behind `import.meta.env.DEV`.
export function installDebug(app: App, win: Window): void {
  win.__stansworld = {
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
