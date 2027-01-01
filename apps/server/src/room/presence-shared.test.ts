import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TICK_MS, quantise, type ServerMessage } from '@stansworld/protocol';
import { playerKey } from '../identity';
import type { AwakeCharacter } from './awake';
import { Presence } from './presence';
import { makeFixture, playerBytes, RecordingSink, type Fixture } from './kit';
import { Session, type SessionHost } from './session';

const host: SessionHost = { handleFrame: () => undefined, handleDisconnected: () => undefined };

let fx: Fixture;
let mono: number;
let presence: Presence;
beforeEach(() => {
  fx = makeFixture();
  mono = 1000;
  presence = new Presence({ store: fx.store, mono: () => mono, wall: () => TICK_MS * 100 });
});
afterEach(() => fx.close());

const X0 = 8 * 64 + 32;
const Z0 = 8 * 64 + 32;

function player(n: number, x: number) {
  const row = fx.character(n, `P${n}`, x, Z0);
  const sink = new RecordingSink();
  const session = new Session(host, sink, playerBytes(n), playerKey(playerBytes(n)));
  session.state = 'active';
  const character = {
    id: row.id,
    playerId: playerBytes(n),
    playerKey: playerKey(playerBytes(n)),
    slot: n - 1,
    validator: { authority: { x: quantise(x), z: quantise(Z0), heading: 0 } },
    motion: 0,
    session,
    graceEndsMono: undefined,
    lastActivityMono: mono,
    lastActiveAt: 0,
    dirty: false,
  } as unknown as AwakeCharacter;
  return {
    character,
    session,
    take(): ServerMessage[] {
      session.deliver();
      const out = [...sink.all];
      sink.clear();
      return out;
    },
    moveTo(nx: number, heading = 0) {
      character.validator = {
        authority: { x: quantise(nx), z: quantise(Z0), heading },
      } as AwakeCharacter['validator'];
      character.motion = 1;
      presence.moved(character);
    },
  };
}

const moversOf = (messages: ServerMessage[]) =>
  messages.flatMap((m) => (m.type === 'UPDATE' ? m.movers : []));

describe('a write to a queued mover (the outbox is public, sinks and observers are user code)', () => {
  it('reaches neither the other viewers of that mover nor presence next tick', () => {
    const viewers = [player(1, X0), player(2, X0 + 1), player(3, X0 + 2), player(4, X0 + 3)];
    for (const p of viewers) presence.attach(p.character, p.session, 'wake');
    for (const p of viewers) p.take();
    const mover = viewers[3]!;
    mover.moveTo(X0 + 40);
    presence.tick();
    const expectedX = quantise(X0 + 40);

    const queuedUpdate = (p: (typeof viewers)[number]) =>
      p.session.queued.find((m) => m.type === 'UPDATE') as
        { movers: { x: number; z: number; slot: number }[] } | undefined;
    const writes = [viewers[1]!, viewers[0]!];
    for (const writer of writes) {
      const record = queuedUpdate(writer)!.movers[0]!;
      try {
        record.x = 1;
        record.z = 2;
        record.slot = 200;
      } catch {
        // a frozen record may refuse the write
      }
    }

    for (const viewer of [viewers[0]!, viewers[1]!, viewers[2]!]) {
      const movers = moversOf(viewer.take());
      expect(movers).toHaveLength(1);
      expect(movers[0]).toMatchObject({ slot: 3, x: expectedX, z: quantise(Z0) });
    }

    mono += 10;
    presence.tick();
    for (const viewer of [viewers[0]!, viewers[1]!, viewers[2]!]) {
      expect(viewer.take()).toEqual([]);
    }
  });
});

describe('UPDATE records in slot order, whatever order the viewer learned them in', () => {
  it.each([[[2, 3, 4]], [[2, 4, 3]], [[3, 2, 4]], [[4, 3, 2]]])(
    'learned in player order %j: every field of every record, ascending slot',
    (order) => {
      const viewer = player(1, X0);
      presence.attach(viewer.character, viewer.session, 'wake');
      const others = new Map(order.map((n) => [n, player(n, X0 + n)]));
      for (const n of order)
        presence.attach(others.get(n)!.character, others.get(n)!.session, 'wake');
      viewer.take();
      for (const n of [2, 3, 4]) others.get(n)!.moveTo(X0 + 10 * n, n * 7);
      presence.tick();
      const [update] = viewer.take();
      expect(update).toMatchObject({ type: 'UPDATE' });
      expect((update as { movers: unknown[] }).movers).toEqual(
        [2, 3, 4].map((n) => ({
          slot: n - 1,
          x: quantise(X0 + 10 * n),
          z: quantise(Z0),
          heading: n * 7,
          state: 1,
        })),
      );
    },
  );
});
