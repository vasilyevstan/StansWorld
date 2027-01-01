import { clientTimings } from './config/testTimers';
import {
  countingSocket,
  emptyCounters,
  type Counters,
  type CountableSocket,
} from './debug/snapshot';
import { InputBinding } from './input/binding';
import { isGameKey } from './input/intent';
import { wakesOnKey } from './input/wake';
import { NetClient, type DrawnRemote, type NetEvent, type WebSocketLike } from './net';
import { createCharacter, fetchMe, type MeView } from './ui/api';
import { buildScreen, type ScreenModel } from './ui/dom';
import { clearReloadMark, consumeResume, createReloader, loadFixtureWorld } from './world';

export interface App {
  net: NetClient;
  counters: Counters;
  remotes(): readonly DrawnRemote[];
}

export function startApp(root: HTMLElement, win: Window & typeof globalThis): App {
  const doc = win.document;
  const counters = emptyCounters();
  const input = new InputBinding(win);
  const wsUrl = `${win.location.protocol === 'https:' ? 'wss' : 'ws'}://${win.location.host}/ws`;

  const net = new NetClient({
    connect: () => {
      counters.connects++;
      return countingSocket(
        new win.WebSocket(wsUrl) as unknown as WebSocketLike & CountableSocket,
        counters,
      );
    },
    clock: { now: () => win.performance.now() },
    timers: {
      after: (ms, task) => {
        const handle = win.setTimeout(task, ms);
        return () => win.clearTimeout(handle);
      },
    },
    visibility: {
      hidden: () => doc.visibilityState === 'hidden',
      subscribe: (listener) => {
        const on = (): void => listener(doc.visibilityState === 'hidden');
        doc.addEventListener('visibilitychange', on);
        return () => doc.removeEventListener('visibilitychange', on);
      },
    },
    activity: input.tracker,
    world: loadFixtureWorld(),
    reload: createReloader(
      win.sessionStorage,
      () => win.location.reload(),
      () => entering,
    ),
    timings: clientTimings(),
  });

  let me: MeView | 'loading' | 'failed' = 'loading';
  let entering: number | undefined;
  const enter = (id: number): void => {
    entering = id;
    net.enter(id);
  };
  let fetchedAtMs = 0;
  let createMessage: string | undefined;
  let creating = false;
  let remotes: readonly DrawnRemote[] = [];

  const render = (): void => {
    const model: ScreenModel = {
      state: net.state,
      me,
      fetchedAtMs,
      nowMs: win.performance.now(),
      createMessage,
      creating,
    };
    root.replaceChildren(
      buildScreen(doc, model, {
        enter,
        create: (name) => void create(name),
        backToTitle: () => net.backToTitle(),
        reload: () => win.location.reload(),
      }),
    );
  };

  const refreshRoster = async (): Promise<void> => {
    const fetched = await fetchMe(win.fetch.bind(win));
    fetchedAtMs = win.performance.now();
    me = fetched ?? 'failed';
    if (net.state.kind === 'title') render();
  };

  const create = async (name: string): Promise<void> => {
    creating = true;
    createMessage = undefined;
    render();
    const result = await createCharacter(win.fetch.bind(win), name);
    creating = false;
    if (!result.ok) createMessage = result.message;
    await refreshRoster();
    render();
  };

  net.subscribe((event: NetEvent) => {
    if (event.type === 'correct') counters.corrections++;
    if (event.type === 'reject') counters.rejects++;
    if (event.type === 'fault') counters.faults++;
    if (event.type !== 'state') return;
    if (event.state.kind === 'world') clearReloadMark(win.sessionStorage);
    if (event.state.kind !== 'world') {
      remotes = [];
      input.releaseAll();
    }
    createMessage = undefined;
    if (event.state.kind === 'title') void refreshRoster();
    render();
  });

  win.addEventListener(
    'keydown',
    (event) => {
      const target = event.target as HTMLElement | null;
      const kind = net.state.kind;
      if (event.code === 'Escape') {
        if (kind !== 'title') net.backToTitle();
        return;
      }
      if (kind === 'world' && isGameKey(event.code)) event.preventDefault();
      if (target && !wakesOnKey(target.tagName, event.code)) return;
      if (kind === 'asleep' || kind === 'busy' || kind === 'full') net.wake();
    },
    true,
  );

  let last = win.performance.now();
  const loop = (now: number): void => {
    const dt = Math.min(now - last, 100);
    last = now;
    if (net.state.kind === 'world') {
      net.frame(dt, input.intent(0));
      remotes = net.remotePoses(dt);
    }
    win.requestAnimationFrame(loop);
  };
  win.requestAnimationFrame(loop);

  // After a world-pack reload the player goes straight back into the character they were entering.
  const resumeId = consumeResume(win.sessionStorage);
  void refreshRoster().then(() => {
    if (resumeId === null || net.state.kind !== 'title' || typeof me !== 'object') return;
    if (me.characters.some((c) => c.id === resumeId)) enter(resumeId);
  });
  render();
  return { net, counters, remotes: () => remotes };
}
