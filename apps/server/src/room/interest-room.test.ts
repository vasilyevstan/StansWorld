import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForgetReason, type ServerMessage } from '@stansworld/protocol';
import { CharacterState } from '../store';
import type { RoomListener } from './awake';
import { frame, makeFixture, moveTo, playerBytes, expectQuiet, type Fixture } from './kit';

let fx: Fixture;
beforeEach(() => {
  fx = makeFixture();
});
afterEach(() => fx.close());

type Cell = Extract<ServerMessage, { type: 'CELL' }>;
const cellsIn = (messages: readonly ServerMessage[]): Cell[] =>
  messages.filter((m) => m.type === 'CELL') as Cell[];
const sleepersIn = (messages: readonly ServerMessage[]) =>
  cellsIn(messages).flatMap((c) => c.sleepers);

const tick = (ms: number) => {
  fx.clock.advance(ms);
  fx.room.advance(fx.clock.monotonic());
};

describe('interest on join', () => {
  it('answers HELLO with WELCOME and then the 25 CELLs in the same frame', () => {
    const c = fx.character(1, 'Ann', 150, 300);
    const { sink } = fx.join(1, c.id);
    expect(sink.types()[0]).toBe('WELCOME');
    expect(sink.types().slice(1)).toEqual(Array(25).fill('CELL'));
    expect(sink.frames).toHaveLength(1);
    expect(cellsIn(sink.messages).map((m) => m.cell)).toEqual(
      [...cellsIn(sink.messages).map((m) => m.cell)].sort((a, b) => a - b),
    );
  });

  it('lists sleepers of other players, never the joining character or an awake one', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300, 9);
    const cy = fx.character(3, 'Cy', 170, 300);
    fx.join(3, cy.id);
    const { sink } = fx.join(1, me.id);
    const listed = sleepersIn(sink.messages);
    expect(listed.map((s) => s.id)).toEqual([bob.id]);
    expect(listed[0]).toMatchObject({ x: 160 * 64, z: 300 * 64, heading: 9, revision: 1 });
  });

  it('keeps a sleeper from an earlier run: the index is built from the store at boot', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    fx.reopen();
    const { sink } = fx.join(1, me.id);
    expect(sleepersIn(sink.messages).map((s) => s.id)).toEqual([bob.id]);
  });

  it('lists a character left awake by a crash as a sleeper after recovery', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    fx.store.wakeCharacter(playerBytes(2), bob.id);
    fx.reopen();
    expect(fx.store.getCharacter(bob.id)!.state).toBe(CharacterState.asleep);
    const { sink } = fx.join(1, me.id);
    expect(sleepersIn(sink.messages).map((s) => s.id)).toEqual([bob.id]);
  });

  it('sends a new socket the full AOI again when it takes over a character in its grace period', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const first = fx.join(1, me.id);
    first.session.disconnected();
    const second = fx.connect(1);
    second.session.receive(frame({ type: 'HELLO', version: 1, characterId: me.id }));
    expect(second.sink.types()).toEqual(['WELCOME', ...Array(25).fill('CELL')]);
    expect(first.sink.types().filter((t) => t === 'CELL')).toHaveLength(25);
  });

  it('a throwing user listener cannot stop the CELLs (observers cannot affect the room)', () => {
    fx.close();
    const bad: RoomListener = {
      onAttach() {
        throw new Error('observer bug');
      },
    };
    fx = makeFixture({ room: { listener: bad } });
    const c = fx.character(1, 'Ann', 150, 300);
    const { sink } = fx.join(1, c.id);
    expect(sink.types()).toEqual(['WELCOME', ...Array(25).fill('CELL')]);
    expect(fx.logs.some((l) => l.includes('listener onAttach failed'))).toBe(true);
    expectQuiet(fx.room);
  });
});

describe('interest while others come and go', () => {
  it('FORGET(woke) reaches a viewer in the operation that woke the sleeper', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 160, 300);
    const watching = fx.join(1, a.id);
    watching.sink.clear();
    fx.join(2, b.id);
    expect(watching.sink.messages).toEqual([
      { type: 'FORGET', id: b.id, reason: ForgetReason.woke },
    ]);
  });

  it('shows a character that falls asleep in a CELL after the next tick past 10 s', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 160, 300);
    const watching = fx.join(1, a.id);
    const other = fx.join(2, b.id);
    watching.sink.clear();
    other.session.receive(frame({ type: 'SLEEP' }));
    expect(watching.sink.messages).toEqual([]);
    tick(9_999);
    expect(watching.sink.messages).toEqual([]);
    tick(1);
    const cells = cellsIn(watching.sink.messages);
    expect(cells).toHaveLength(1);
    expect(cells[0].sleepers.map((s) => s.id)).toEqual([b.id]);
    expectQuiet(fx.room);
  });

  it('the idle sleep of a character shows up the same way', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 160, 300);
    const watching = fx.join(1, a.id);
    fx.join(2, b.id);
    watching.sink.clear();
    // Keep the watcher alive while Bob idles out.
    for (let i = 0; i < 13; i++) {
      tick(10_000);
      watching.session.receive(frame({ type: 'ACTIVE' }));
    }
    expect(sleepersIn(watching.sink.messages).map((s) => s.id)).toEqual([b.id]);
  });

  it('FORGET(expired) from a purge notification reaches a viewer that lists the sleeper', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 160, 300);
    const watching = fx.join(1, a.id);
    watching.sink.clear();
    fx.room.forget([b.id]);
    expect(watching.sink.messages).toEqual([
      { type: 'FORGET', id: b.id, reason: ForgetReason.expired },
    ]);
    expectQuiet(fx.room);
  });

  it('refreshSleeper tells the room about a created, renamed and deleted sleeper', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const watching = fx.join(1, a.id);
    watching.sink.clear();
    const b = fx.character(2, 'Bob', 160, 300);
    fx.room.refreshSleeper(b.id);
    expect(watching.sink.messages).toEqual([]);
    tick(10_000);
    expect(sleepersIn(watching.sink.messages).map((s) => s.id)).toEqual([b.id]);
    watching.sink.clear();

    fx.store.updateCharacter(b.id, { name: 'Bobby' });
    fx.room.refreshSleeper(b.id);
    tick(10_000);
    expect(sleepersIn(watching.sink.messages)[0].revision).toBe(2);
    watching.sink.clear();

    fx.store.deleteAsleepCharacter(playerBytes(2), b.id);
    fx.room.refreshSleeper(b.id);
    expect(watching.sink.messages).toEqual([
      { type: 'FORGET', id: b.id, reason: ForgetReason.deleted },
    ]);
    expectQuiet(fx.room);
  });

  it.each([0, -1, 1.5, Number.NaN, 268435456, '7', undefined])(
    'refreshSleeper refuses the bad id %s and takes no clock sample',
    (id) => {
      const reads = fx.clock.wallReads + fx.clock.monoReads;
      expect(() => fx.room.refreshSleeper(id as number)).toThrow(RangeError);
      expect(fx.clock.wallReads + fx.clock.monoReads).toBe(reads);
      expectQuiet(fx.room);
    },
  );

  it('crossing a border in the room adds the new column once and not again on the way back', () => {
    const c = fx.character(1, 'Ann', 191.5, 300);
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    const crossings: number[] = [];
    for (let i = 0; i < 20; i++) {
      fx.clock.advance(1000);
      session.receive(moveTo(i % 2 === 0 ? 192.5 : 191.5, 300, 0, 1));
      crossings.push(cellsIn(sink.messages).length);
      fx.room.advance(fx.clock.monotonic());
    }
    expect(session.state).toBe('active');
    expect(cellsIn(sink.messages)).toHaveLength(5);
    expect(crossings.slice(1).every((n) => n === 5)).toBe(true);
  });

  it('a closed session queues nothing more, even if the room still has news', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const watching = fx.join(1, a.id);
    watching.session.disconnected();
    watching.sink.clear();
    const b = fx.character(2, 'Bob', 160, 300);
    fx.room.refreshSleeper(b.id);
    tick(20_000);
    expect(watching.sink.messages).toEqual([]);
  });
});
