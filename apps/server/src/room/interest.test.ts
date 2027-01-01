import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CELL_SLEEPER_CAP, ForgetReason, quantise, type ServerMessage } from '@stansworld/protocol';
import { playerKey } from '../identity';
import { CharacterState } from '../store';
import { cellOf, cellsAround } from './aoi';
import { Interest, type Viewer } from './interest';
import { makeFixture, playerBytes, RecordingSink, type Fixture } from './kit';
import { Session, type SessionHost } from './session';

const host: SessionHost = { handleFrame: () => undefined, handleDisconnected: () => undefined };

let fx: Fixture;
let mono: number;
let interest: Interest;
beforeEach(() => {
  fx = makeFixture();
  mono = 1000;
});
afterEach(() => fx.close());

const start = () => {
  interest = new Interest({
    store: fx.store,
    ttlMs: fx.room.config.ttlMs,
    mono: () => mono,
    wall: () => fx.clock.now(),
    log: (m) => fx.logs.push(m),
  });
};

interface Watcher {
  viewer: Viewer;
  sink: RecordingSink;
  session: Session;
  position: { x: number; z: number };
  // What was queued since the last call, decoded.
  take(): ServerMessage[];
}

function watcher(player: number, id: number, x: number, z: number): Watcher {
  const sink = new RecordingSink();
  const session = new Session(host, sink, playerBytes(player), playerKey(playerBytes(player)));
  session.state = 'active';
  const position = { x: quantise(x), z: quantise(z) };
  const viewer: Viewer = {
    id,
    playerKey: playerKey(playerBytes(player)),
    session,
    validator: { authority: position },
  };
  return {
    viewer,
    sink,
    session,
    position,
    take() {
      session.deliver();
      const out = [...sink.all];
      sink.clear();
      return out;
    },
  };
}

const moveTo = (w: Watcher, x: number, z: number) => {
  w.position.x = quantise(x);
  w.position.z = quantise(z);
  interest.moved(w.viewer);
};

const cellsOf = (messages: ServerMessage[]) =>
  messages.filter((m) => m.type === 'CELL') as Extract<ServerMessage, { type: 'CELL' }>[];

// The centre of cell (cx, cz) in metres.
const centre = (cx: number, cz: number) => ({ x: cx * 64 + 32, z: cz * 64 + 32 });

describe('the AOI on attach', () => {
  it('sends the 25 cells around an interior player, ascending, all empty', () => {
    start();
    const p = centre(8, 8);
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    const cells = cellsOf(w.take());
    expect(cells.map((c) => c.cell)).toEqual(cellsAround(cellOf(quantise(p.x), quantise(p.z)), 2));
    expect(cells).toHaveLength(25);
    for (const c of cells)
      expect(c).toEqual({ type: 'CELL', cell: c.cell, overflow: 0, sleepers: [] });
    expect(interest.subscribed(901)).toEqual(cells.map((c) => c.cell));
  });

  it.each([
    [0.5, 0.5],
    [1023.9, 1023.9],
    [0.5, 1023.9],
    [1023.9, 0.5],
  ])('sends only the 9 cells inside the world at the corner (%s, %s)', (x, z) => {
    start();
    const w = watcher(1, 901, x, z);
    interest.attach(w.viewer, w.session, 'wake');
    expect(cellsOf(w.take())).toHaveLength(9);
  });

  it('lists a sleeper with its quantised position, heading and revision in its own cell only', () => {
    const p = centre(8, 8);
    const s = fx.character(2, 'Bob', p.x + 5, p.z - 3, 77);
    const far = fx.character(2, 'Far', 20, 20);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    const cells = cellsOf(w.take());
    const listing = cells.filter((c) => c.sleepers.length > 0);
    expect(listing).toHaveLength(1);
    expect(listing[0].cell).toBe(cellOf(quantise(p.x + 5), quantise(p.z - 3)));
    expect(listing[0].sleepers).toEqual([
      { id: s.id, x: quantise(p.x + 5), z: quantise(p.z - 3), heading: 77, revision: 1 },
    ]);
    expect(cells.flatMap((c) => c.sleepers).some((x) => x.id === far.id)).toBe(false);
  });

  it('never lists an awake character, and a takeover resends everything to the new socket', () => {
    const p = centre(8, 8);
    const sleeping = fx.character(2, 'Bob', p.x, p.z);
    const awake = fx.character(3, 'Cy', p.x + 1, p.z);
    fx.store.wakeCharacter(playerBytes(3), awake.id);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    expect(cellsOf(w.take()).flatMap((c) => c.sleepers.map((s) => s.id))).toEqual([sleeping.id]);

    const again = watcher(1, 901, p.x, p.z);
    interest.attach(again.viewer, again.session, 'takeover');
    expect(cellsOf(again.take())).toHaveLength(25);
    expect(interest.subscribed(901)).toHaveLength(25);
    // The old socket is no longer written to.
    interest.changed(sleeping.id);
    mono += 60_000;
    interest.tick();
    expect(w.take()).toEqual([]);
  });

  it('removes a woken character from the lists of others with FORGET(woke) and lists it to nobody', () => {
    const p = centre(8, 8);
    const bob = fx.character(2, 'Bob', p.x + 2, p.z);
    start();
    const watching = watcher(1, 901, p.x, p.z);
    interest.attach(watching.viewer, watching.session, 'wake');
    watching.take();
    fx.store.wakeCharacter(playerBytes(2), bob.id);
    const bobsView = watcher(2, bob.id, p.x + 2, p.z);
    interest.attach(bobsView.viewer, bobsView.session, 'wake');
    expect(watching.take()).toEqual([{ type: 'FORGET', id: bob.id, reason: ForgetReason.woke }]);
    expect(cellsOf(bobsView.take()).flatMap((c) => c.sleepers)).toEqual([]);
  });
});

describe('the cap of 48 per cell', () => {
  const crowd = (n: number, owner: number, x: number, z: number) =>
    Array.from({ length: n }, (_, i) => fx.character(owner, `S${owner}-${i}`, x, z));

  it('lists 48 with the overflow count, the viewer’s own first, then by id', () => {
    const p = centre(8, 8);
    const others = crowd(60, 2, p.x, p.z);
    const mine = crowd(3, 1, p.x, p.z);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    const cell = cellsOf(w.take()).find((c) => c.sleepers.length > 0)!;
    expect(cell.sleepers).toHaveLength(CELL_SLEEPER_CAP);
    expect(cell.sleepers.slice(0, 3).map((s) => s.id)).toEqual(mine.map((s) => s.id));
    expect(cell.sleepers.slice(3).map((s) => s.id)).toEqual(others.slice(0, 45).map((s) => s.id));
    expect(cell.overflow).toBe(63 - CELL_SLEEPER_CAP);

    const stranger = watcher(9, 902, p.x, p.z);
    interest.attach(stranger.viewer, stranger.session, 'wake');
    const theirs = cellsOf(stranger.take()).find((c) => c.sleepers.length > 0)!;
    expect(theirs.sleepers.map((s) => s.id).slice(0, 3)).toEqual(
      others.slice(0, 3).map((s) => s.id),
    );
    expect(theirs.sleepers).toHaveLength(CELL_SLEEPER_CAP);
  });

  it('does not overflow at exactly 48 and overflows by one at 49', () => {
    const p = centre(8, 8);
    crowd(48, 2, p.x, p.z);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    expect(cellsOf(w.take()).find((c) => c.sleepers.length > 0)!.overflow).toBe(0);
    const [extra] = crowd(1, 2, p.x, p.z);
    interest.changed(extra.id);
    mono += 10_000;
    interest.tick();
    const resent = cellsOf(w.take());
    expect(resent).toHaveLength(1);
    expect(resent[0].sleepers).toHaveLength(48);
    expect(resent[0].overflow).toBe(1);
  });

  it('sends a FORGET for a listed sleeper only, and lets an overflow sleeper in when room opens up', () => {
    const p = centre(8, 8);
    const ids = crowd(49, 2, p.x, p.z).map((s) => s.id);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    // The 49th is not listed: the client has never heard of it, so it gets no FORGET.
    interest.forgotten([ids[48]], ForgetReason.expired);
    expect(w.take()).toEqual([]);
    // A listed one is forgotten at once.
    interest.forgotten([ids[0]], ForgetReason.expired);
    expect(w.take()).toEqual([{ type: 'FORGET', id: ids[0], reason: ForgetReason.expired }]);
  });
});

describe('CELL resends', () => {
  it('counts the 10 s from the last CELL sent, not from the subscription', () => {
    const p = centre(8, 8);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    mono += 60_000;
    interest.changed(fx.character(2, 'A', p.x, p.z).id);
    interest.tick();
    expect(cellsOf(w.take())).toHaveLength(1);
    interest.changed(fx.character(2, 'B', p.x + 1, p.z).id);
    mono += 1_000;
    interest.tick();
    expect(w.take()).toEqual([]);
    mono += 9_000;
    interest.tick();
    expect(cellsOf(w.take())).toHaveLength(1);
  });

  it('sends no CELL after a FORGET that already brought the client up to date', () => {
    const p = centre(8, 8);
    const a = fx.character(2, 'A', p.x, p.z);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    interest.forgotten([a.id], ForgetReason.expired);
    expect(w.take()).toEqual([{ type: 'FORGET', id: a.id, reason: ForgetReason.expired }]);
    mono += 60_000;
    interest.tick();
    expect(w.take()).toEqual([]);
  });

  it('sends no CELL when a sleeper merely expires: FORGET(expired) comes with the purge', () => {
    const p = centre(8, 8);
    fx.character(2, 'A', p.x, p.z);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    fx.clock.advance(fx.room.config.ttlMs);
    mono += 60_000;
    interest.tick();
    expect(w.take()).toEqual([]);
  });

  it('a sleeper that changes cell is resent to the viewers of both cells', () => {
    const p = centre(8, 8);
    const a = fx.character(2, 'A', p.x, p.z);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    const moved = centre(9, 8);
    fx.store.wakeCharacter(playerBytes(2), a.id);
    fx.store.sleepCharacter(a.id, { x: moved.x, z: moved.z });
    interest.changed(a.id);
    mono += 10_000;
    interest.tick();
    const sent = cellsOf(w.take());
    expect(sent.map((c) => c.cell)).toEqual(
      [cellOf(quantise(p.x), quantise(p.z)), cellOf(quantise(moved.x), quantise(moved.z))].sort(
        (x, y) => x - y,
      ),
    );
    expect(sent.flatMap((c) => c.sleepers.map((s) => s.id))).toEqual([a.id]);
  });

  it('replaces the whole cell, at most once in 10 s per cell, and only on a real change', () => {
    const p = centre(8, 8);
    const a = fx.character(2, 'A', p.x, p.z);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    const b = fx.character(2, 'B', p.x + 1, p.z);
    interest.changed(b.id);
    // Nothing leaves before the next tick, and nothing leaves inside the 10 s window.
    expect(w.take()).toEqual([]);
    mono += 9_999;
    interest.tick();
    expect(w.take()).toEqual([]);
    mono += 1;
    interest.tick();
    const sent = cellsOf(w.take());
    expect(sent).toHaveLength(1);
    expect(sent[0].sleepers.map((s) => s.id)).toEqual([a.id, b.id]);
    // Control: nothing is dirty any more, and a repeated tick sends nothing.
    mono += 60_000;
    interest.tick();
    expect(w.take()).toEqual([]);
  });

  it('sends nothing for a change that leaves the cell the client knows unchanged', () => {
    const p = centre(8, 8);
    const a = fx.character(2, 'A', p.x, p.z);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    interest.changed(a.id);
    mono += 60_000;
    interest.tick();
    expect(w.take()).toEqual([]);
  });

  it('sends a new revision of a listed sleeper (a rename or a new look)', () => {
    const p = centre(8, 8);
    const a = fx.character(2, 'A', p.x, p.z);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    fx.store.updateCharacter(a.id, { name: 'Ann' });
    interest.changed(a.id);
    mono += 10_000;
    interest.tick();
    expect(cellsOf(w.take())[0].sleepers[0].revision).toBe(2);
  });

  it('ignores a change outside every subscribed cell', () => {
    const p = centre(8, 8);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    const far = fx.character(2, 'Far', 20, 20);
    interest.changed(far.id);
    mono += 60_000;
    interest.tick();
    expect(w.take()).toEqual([]);
  });

  it('a sleeper that falls asleep inside the AOI appears after the tick, and the sleeper leaves the viewer’s own list', () => {
    const p = centre(8, 8);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    const bob = fx.character(2, 'Bob', p.x + 3, p.z);
    fx.store.wakeCharacter(playerBytes(2), bob.id);
    const bobView = watcher(2, bob.id, p.x + 3, p.z);
    interest.attach(bobView.viewer, bobView.session, 'wake');
    expect(interest.subscribed(bob.id)).toHaveLength(25);
    w.take();
    fx.store.sleepCharacter(bob.id, { x: p.x + 3, z: p.z, heading: 5 });
    interest.slept({ ...bobView.viewer, session: undefined });
    expect(interest.subscribed(bob.id)).toEqual([]);
    expect(w.take()).toEqual([]);
    mono += 10_000;
    interest.tick();
    expect(cellsOf(w.take())[0].sleepers.map((s) => s.id)).toEqual([bob.id]);
  });
});

describe('deletion, expiry and the TTL', () => {
  it('sends FORGET(deleted) for a deleted sleeper and FORGET(woke) for one that woke elsewhere', () => {
    const p = centre(8, 8);
    const a = fx.character(2, 'A', p.x, p.z);
    const b = fx.character(3, 'B', p.x + 1, p.z);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    expect(fx.store.deleteAsleepCharacter(playerBytes(2), a.id)).toBe('deleted');
    interest.changed(a.id);
    expect(w.take()).toEqual([{ type: 'FORGET', id: a.id, reason: ForgetReason.deleted }]);
    fx.store.wakeCharacter(playerBytes(3), b.id);
    interest.changed(b.id);
    expect(w.take()).toEqual([{ type: 'FORGET', id: b.id, reason: ForgetReason.woke }]);
    // Asking again about what is already gone says nothing more.
    interest.changed(a.id);
    interest.changed(b.id);
    expect(w.take()).toEqual([]);
  });

  it('lists a sleeper at TTL - 1 ms and does not at the TTL', () => {
    const p = centre(8, 8);
    fx.character(2, 'A', p.x, p.z);
    const ttl = fx.room.config.ttlMs;
    fx.clock.advance(ttl - 1);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    expect(cellsOf(w.take()).flatMap((c) => c.sleepers)).toHaveLength(1);
    fx.clock.advance(1);
    const late = watcher(1, 902, p.x, p.z);
    interest.attach(late.viewer, late.session, 'wake');
    expect(cellsOf(late.take()).flatMap((c) => c.sleepers)).toHaveLength(0);
  });

  it('does not load an expired sleeper at boot', () => {
    const p = centre(8, 8);
    fx.character(2, 'A', p.x, p.z);
    fx.clock.advance(fx.room.config.ttlMs);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    expect(cellsOf(w.take()).flatMap((c) => c.sleepers)).toEqual([]);
    expect(interest.sleeperCount).toBe(0);
  });

  it('counts a live sleeper at boot', () => {
    fx.character(2, 'A', 10, 10);
    start();
    expect(interest.sleeperCount).toBe(1);
  });

  it('a purge notification is FORGET(expired) for listed sleepers only', () => {
    const p = centre(8, 8);
    const a = fx.character(2, 'A', p.x, p.z);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    interest.forgotten([a.id, 424242], ForgetReason.expired);
    expect(w.take()).toEqual([{ type: 'FORGET', id: a.id, reason: ForgetReason.expired }]);
  });

  it('stores state 0 rows only: the boot list skips awake rows', () => {
    const p = centre(8, 8);
    const awake = fx.character(2, 'A', p.x, p.z);
    fx.store.wakeCharacter(playerBytes(2), awake.id);
    expect(fx.store.getCharacter(awake.id)!.state).toBe(CharacterState.awake);
    start();
    const w = watcher(1, 901, p.x, p.z);
    interest.attach(w.viewer, w.session, 'wake');
    expect(cellsOf(w.take()).flatMap((c) => c.sleepers)).toEqual([]);
  });
});

describe('hysteresis', () => {
  it('adds a column on entering a new cell, drops only beyond 7 x 7, and re-adds on return', () => {
    start();
    const home = centre(5, 5);
    const w = watcher(1, 901, home.x, home.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();

    const step = (cx: number) => {
      const c = centre(cx, 5);
      moveTo(w, c.x, c.z);
      const out = w.take();
      return {
        added: cellsOf(out).map((m) => m.cell),
        dropped: out.filter((m) => m.type === 'CELL_DROP').map((m) => (m as { cell: number }).cell),
      };
    };
    const column = (cx: number) => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => cx | (i << 4));
    const wanted = (cx: number) => column(cx).filter((c) => c >> 4 >= 3 && c >> 4 <= 7);

    expect(step(6)).toEqual({ added: wanted(8), dropped: [] });
    expect(step(7)).toEqual({ added: wanted(9), dropped: wanted(3) });
    // Back one cell: everything 4..9 is still subscribed and nothing is beyond 3 cells.
    expect(step(6)).toEqual({ added: [], dropped: [] });
    // Back at 5: column 9 is 4 cells away and goes; column 3 is back inside 5 x 5 and is re-sent.
    expect(step(5)).toEqual({ added: wanted(3), dropped: wanted(9) });
    expect(interest.subscribed(901)).toHaveLength(25 + 5);
  });

  it('sends nothing for a move inside the same cell', () => {
    start();
    const home = centre(5, 5);
    const w = watcher(1, 901, home.x, home.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    moveTo(w, home.x + 10, home.z - 10);
    expect(w.take()).toEqual([]);
  });

  it('20 alternating crossings of one interior border add at most 5 CELLs, none after warm-up', () => {
    start();
    const border = 6 * 64;
    const w = watcher(1, 901, border - 0.5, 5 * 64 + 32);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    const extra: ServerMessage[] = [];
    let afterWarmUp = 0;
    for (let i = 0; i < 20; i++) {
      moveTo(w, i % 2 === 0 ? border + 0.5 : border - 0.5, 5 * 64 + 32);
      const out = w.take();
      extra.push(...out);
      if (i > 0) afterWarmUp += out.length;
    }
    expect(cellsOf(extra).length).toBeLessThanOrEqual(5);
    expect(cellsOf(extra)).toHaveLength(5);
    expect(extra.filter((m) => m.type === 'CELL_DROP')).toHaveLength(0);
    expect(afterWarmUp).toBe(0);
  });

  it('refuses a position outside the u16 range and keeps its subscription', () => {
    start();
    const home = centre(5, 5);
    const w = watcher(1, 901, home.x, home.z);
    interest.attach(w.viewer, w.session, 'wake');
    w.take();
    const before = interest.subscribed(901);
    w.position.x = 70_000;
    expect(() => interest.moved(w.viewer)).toThrow(RangeError);
    expect(interest.subscribed(901)).toEqual(before);
    expect(w.take()).toEqual([]);
  });

  it('ignores a viewer it does not know', () => {
    start();
    const w = watcher(1, 901, 100, 100);
    interest.moved(w.viewer);
    expect(interest.subscribed(901)).toEqual([]);
    expect(w.take()).toEqual([]);
  });
});
