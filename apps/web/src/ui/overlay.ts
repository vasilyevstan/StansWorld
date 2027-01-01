// The full-screen notices of plan 8.1, as data: what to say, whether any key answers it, and
// which buttons it carries. `ui/` reads the client state structurally so it depends on no
// network internals.
export interface ScreenState {
  kind: string;
  cause?: string;
}

export interface Overlay {
  text: string;
  // A key press retries or wakes (Asleep, Busy, Full).
  anyKey: boolean;
  reload: boolean;
  backToTitle: boolean;
}

export function overlayFor(state: ScreenState): Overlay | undefined {
  switch (state.kind) {
    case 'asleep':
      return {
        text:
          state.cause === 'restart'
            ? 'The world restarted — press any key'
            : state.cause === 'kicked'
              ? 'Connection out of sync — your character is sleeping'
              : 'You fell asleep — press any key',
        anyKey: true,
        reload: false,
        backToTitle: true,
      };
    case 'busy':
      return {
        text: 'Already playing in another tab — press any key to retry',
        anyKey: true,
        reload: false,
        backToTitle: true,
      };
    case 'full':
      return {
        text: 'World is full — press any key to retry',
        anyKey: true,
        reload: false,
        backToTitle: true,
      };
    case 'disconnected':
      return { text: 'Reconnecting…', anyKey: false, reload: false, backToTitle: true };
    case 'outdated':
      return {
        text:
          state.cause === 'world'
            ? 'The world changed — reload to continue'
            : 'StansWorld was updated — reload to continue',
        anyKey: false,
        reload: true,
        backToTitle: true,
      };
    case 'loading':
      return { text: 'Entering the world…', anyKey: false, reload: false, backToTitle: false };
    default:
      return undefined;
  }
}

// A line on the title after a failed or ended session.
export function titleNotice(state: ScreenState): string | undefined {
  if (state.kind !== 'title') return undefined;
  switch (state.cause) {
    case 'connect_failed':
      return 'Could not connect to the server.';
    case 'grace_over':
      return 'The connection was lost — your character is sleeping.';
    case 'unavailable':
      return 'The server is not available right now.';
    default:
      return undefined;
  }
}
