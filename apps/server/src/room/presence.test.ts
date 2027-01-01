import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LeaveReason,
  TICK_MS,
  encodeServerFrame,
  quantise,
  type ServerMessage,
} from '@stansworld/protocol';
import { playerKey } from '../identity';
import type { AwakeCharacter } from './awake';
import { IDLE_AFTER_MS, Presence } from './presence';
import { makeFixture, playerBytes, RecordingSink, type Fixture } from './kit';
import { Session, type SessionHost } from './session';

const host: SessionHost = { handleFrame: () => undefined, handleDisconnected: () => undefined };

let fx: Fixture;
let mono: number;
let wall: number;
let presence: Presence;
beforeEach(() => {
  fx = makeFixture();
  mono = 1000;
  wall = 1_893_456_000_000;
  presence = new Presence({ store: fx.store, mono: () => mono, wall: () => wall });
});
afterEach(() => fx.close());

interface Player {
  character: AwakeCharacter;
  sink: RecordingSink;
  session: Session;
  // Decoded and cleared.
  take(): ServerMessage[];
  moveTo(x: number, z: number, heading?: number, motion?: number): void;
}

// A stand-in for the room's record of an awake character: the presence code reads only the fields
// of AwakeCharacter that a real one has, and the test moves the authority directly.
function player(n: number, x: number, z: number, motion = 0): Player {
  const row = fx.character(n, `P${n}`, x, z);
  const sink = new RecordingSink();
  const session = new Session(host, sink, playerBytes(n), playerKey(playerBytes(n)));
  session.state = 'active';
  const character = {
    id: row.id,
    playerId: playerBytes(n),
    playerKey: playerKey(playerBytes(n)),
    slot: n - 1,
    validator: { authority: { x: quantise(x), z: quantise(z), heading: 0 } },
    motion,
    session,
    graceEndsMono: undefined,
    lastActivityMono: mono,
    lastActiveAt: wall,
    dirty: false,
  } as unknown as AwakeCharacter;
  return {
    character,
    sink,
    session,
    take() {
      session.deliver();
      const out = [...sink.all];
      sink.clear();
      return out;
    },
    moveTo(nx, nz, heading = 0, nextMotion = 1) {
      character.validator = {
        authority: { x: quantise(nx), z: quantise(nz), heading },
      } as AwakeCharacter['validator'];
      character.motion = nextMotion;
      presence.moved(character);
    },
  };
}
const join = (p: Player) => presence.attach(p.character, p.session, 'wake');
// A cell centre in metres.
const centre = (cx: number, cz: number) => ({ x: cx * 64 + 32, z: cz * 64 + 32 });

describe('ENTER', () => {
  it('goes both ways on wake: the newcomer learns the others, the others learn the newcomer', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    expect(a.take()).toEqual([]);
    const b = player(2, centre(9, 8).x, centre(9, 8).z, 1);
    join(b);
    expect(b.take()).toEqual([
      {
        type: 'ENTER',
        slot: 0,
        id: a.character.id,
        x: quantise(centre(8, 8).x),
        z: quantise(centre(8, 8).z),
        heading: 0,
        state: 0,
        revision: 1,
      },
    ]);
    expect(a.take()).toEqual([
      {
        type: 'ENTER',
        slot: 1,
        id: b.character.id,
        x: quantise(centre(9, 8).x),
        z: quantise(centre(9, 8).z),
        heading: 0,
        state: 1,
        revision: 1,
      },
    ]);
  });

  it('is not sent for a player outside the 5 x 5 block (2 cells reach, 3 do not)', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const near = player(2, centre(10, 10).x, centre(10, 10).z);
    join(near);
    const far = player(3, centre(11, 8).x, centre(11, 8).z);
    join(far);
    expect(a.take().map((m) => m.type)).toEqual(['ENTER']);
    expect(far.take().map((m) => (m as { id?: number }).id)).toEqual([near.character.id]);
  });

  it('lists the others in ascending slot order and never the player itself', () => {
    const ps = [3, 2, 1].map((n) => player(n, centre(8, 8).x + n, centre(8, 8).z));
    for (const p of ps) join(p);
    const last = ps[2];
    expect(last.take().map((m) => (m as { slot?: number }).slot)).toEqual([1, 2]);
  });

  it('carries the revision of the character and a later revision for a later viewer', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    presence.profile(a.character, 5);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(b);
    expect((b.take()[0] as { revision: number }).revision).toBe(5);
  });

  it('a takeover resets what the socket knows and resends ENTER to that socket only', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(b);
    a.take();
    b.take();
    const fresh = new RecordingSink();
    const session = new Session(host, fresh, playerBytes(2), playerKey(playerBytes(2)));
    session.state = 'active';
    b.character.session = session;
    presence.attach(b.character, session, 'takeover');
    session.deliver();
    expect(fresh.all.map((m) => m.type)).toEqual(['ENTER']);
    expect(a.take()).toEqual([]);
  });
});

describe('LEAVE(0) and the hysteresis', () => {
  it('a takeover starts a fresh AOI: a peer kept only by hysteresis is not announced to the new socket until it is within 2 cells', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(10, 8).x, centre(10, 8).z);
    join(b);
    b.moveTo(centre(11, 8).x, centre(11, 8).z);
    a.take();
    b.take();
    const fresh = new RecordingSink();
    const session = new Session(host, fresh, playerBytes(2), playerKey(playerBytes(2)));
    session.state = 'active';
    b.character.session = session;
    presence.attach(b.character, session, 'takeover');
    session.deliver();
    expect(fresh.all).toEqual([]);
    b.moveTo(centre(10, 8).x, centre(10, 8).z);
    session.deliver();
    expect(fresh.all.map((m) => m.type)).toEqual(['ENTER']);
    expect(a.take()).toEqual([]);
  });

  it('leaves only beyond 3 cells, enters again within 2', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(10, 8).x, centre(10, 8).z);
    join(b);
    a.take();
    b.take();
    b.moveTo(centre(11, 8).x, centre(11, 8).z);
    expect(a.take()).toEqual([]);
    b.moveTo(centre(12, 8).x, centre(12, 8).z);
    expect(a.take()).toEqual([{ type: 'LEAVE', slot: 1, reason: LeaveReason.aoi }]);
    expect(b.take()).toEqual([{ type: 'LEAVE', slot: 0, reason: LeaveReason.aoi }]);
    b.moveTo(centre(11, 8).x, centre(11, 8).z);
    expect(a.take()).toEqual([]);
    b.moveTo(centre(10, 8).x, centre(10, 8).z);
    expect(a.take().map((m) => m.type)).toEqual(['ENTER']);
    expect(b.take().map((m) => m.type)).toEqual(['ENTER']);
  });

  it('20 alternating crossings of the 2-cell / 3-cell border send nothing after the first ENTER', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(11, 8).x, centre(11, 8).z);
    join(b);
    expect(a.take()).toEqual([]);
    for (let i = 0; i < 20; i++) {
      const cell = i % 2 === 0 ? 10 : 11;
      b.moveTo(centre(cell, 8).x, centre(cell, 8).z);
    }
    expect(a.take().map((m) => m.type)).toEqual(['ENTER']);
    expect(b.take().map((m) => m.type)).toEqual(['ENTER']);
  });

  it('the viewer walking away sends LEAVE to itself and to the other', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(9, 8).x, centre(9, 8).z);
    join(b);
    a.take();
    b.take();
    a.moveTo(centre(4, 8).x, centre(4, 8).z);
    expect(a.take()).toEqual([{ type: 'LEAVE', slot: 1, reason: LeaveReason.aoi }]);
    expect(b.take()).toEqual([{ type: 'LEAVE', slot: 0, reason: LeaveReason.aoi }]);
  });

  it('a move inside the same cell reconciles nothing and sends no LEAVE or ENTER', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(9, 8).x, centre(9, 8).z);
    join(b);
    a.take();
    b.take();
    b.moveTo(centre(9, 8).x + 1, centre(9, 8).z);
    expect(a.take()).toEqual([]);
  });
});

describe('UPDATE', () => {
  it('orders movers by slot even when the viewer learned of them in another order', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    const c = player(3, centre(8, 8).x + 100, centre(8, 8).z);
    const b = player(2, centre(8, 8).x + 400, centre(8, 8).z);
    for (const p of [a, c, b]) join(p);
    b.moveTo(centre(8, 8).x + 150, centre(8, 8).z);
    a.take();
    c.moveTo(centre(8, 8).x + 101, centre(8, 8).z);
    b.moveTo(centre(8, 8).x + 151, centre(8, 8).z);
    presence.tick();
    const [update] = a.take();
    expect((update as { movers: { slot: number }[] }).movers.map((m) => m.slot)).toEqual([1, 2]);
  });

  it('sends nothing when nothing changed, and nothing right after ENTER', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(b);
    a.take();
    b.take();
    presence.tick();
    expect(a.take()).toEqual([]);
    expect(b.take()).toEqual([]);
  });

  it('batches every mover of one tick into one UPDATE per viewer, latest state, ascending slot, stamped', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    const b = player(2, centre(8, 8).x + 5, centre(8, 8).z);
    const c = player(3, centre(8, 8).x + 10, centre(8, 8).z);
    for (const p of [a, b, c]) join(p);
    for (const p of [a, b, c]) p.take();
    c.moveTo(centre(8, 8).x + 11, centre(8, 8).z, 7, 2);
    b.moveTo(centre(8, 8).x + 6, centre(8, 8).z, 3, 1);
    b.moveTo(centre(8, 8).x + 7, centre(8, 8).z, 4, 1);
    presence.tick();
    const stamp = Math.floor(wall / TICK_MS) % 256;
    expect(a.take()).toEqual([
      {
        type: 'UPDATE',
        tick: stamp,
        movers: [
          {
            slot: 1,
            x: quantise(centre(8, 8).x + 7),
            z: quantise(centre(8, 8).z),
            heading: 4,
            state: 1,
          },
          {
            slot: 2,
            x: quantise(centre(8, 8).x + 11),
            z: quantise(centre(8, 8).z),
            heading: 7,
            state: 2,
          },
        ],
      },
    ]);
    // The mover does not hear about itself.
    const forB = b.take();
    expect(forB).toHaveLength(1);
    expect((forB[0] as { movers: { slot: number }[] }).movers.map((m) => m.slot)).toEqual([2]);
    presence.tick();
    expect(a.take()).toEqual([]);
  });

  it('every viewer gets the same record bytes for the same mover (shown once per tick)', () => {
    const at = centre(8, 8);
    const [a, b, c, d] = [1, 2, 3, 4].map((n) => player(n, at.x + n, at.z));
    for (const p of [a, b, c, d]) join(p);
    for (const p of [a, b, c, d]) p.take();
    c.moveTo(at.x + 13, at.z, 7, 2);
    d.moveTo(at.x + 14, at.z, 5, 1);
    presence.tick();
    const stamp = Math.floor(wall / TICK_MS) % 256;
    const moverOf = (slot: number) =>
      slot === 2
        ? { slot, x: quantise(at.x + 13), z: quantise(at.z), heading: 7, state: 2 }
        : { slot, x: quantise(at.x + 14), z: quantise(at.z), heading: 5, state: 1 };
    const reference = (slots: number[]): Uint8Array =>
      encodeServerFrame([{ type: 'UPDATE', tick: stamp, movers: slots.map(moverOf) }]);
    expect(encodeServerFrame(a.take())).toEqual(reference([2, 3]));
    expect(encodeServerFrame(b.take())).toEqual(reference([2, 3]));
    expect(encodeServerFrame(c.take())).toEqual(reference([3]));
    expect(encodeServerFrame(d.take())).toEqual(reference([2]));
  });

  it('the tick stamp is the 100 ms server tick modulo 256', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(a);
    join(b);
    a.take();
    const stamps: number[] = [];
    for (const w of [0, 99, 100, 25_599, 25_600]) {
      wall = 1_893_456_000_000 - (1_893_456_000_000 % 25_600) + w;
      b.moveTo(centre(8, 8).x + 1 + stamps.length, centre(8, 8).z);
      presence.tick();
      stamps.push((a.take()[0] as { tick: number }).tick);
    }
    expect(stamps).toEqual([0, 0, 1, 255, 0]);
  });

  it('is not sent for a mover outside the viewer’s area', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const far = player(2, centre(1, 1).x, centre(1, 1).z);
    join(far);
    a.take();
    far.take();
    far.moveTo(centre(1, 1).x + 1, centre(1, 1).z);
    presence.tick();
    expect(a.take()).toEqual([]);
  });

  it('a session that is closed gets nothing queued', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(b);
    a.take();
    a.session.state = 'closed';
    b.moveTo(centre(8, 8).x + 2, centre(8, 8).z);
    presence.tick();
    expect(a.sink.all).toEqual([]);
  });
});

describe('idle after 500 ms without MOVE', () => {
  it('broadcasts idle at exactly 500 ms and only once, and a MOVE wakes the state again', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(b);
    b.moveTo(centre(8, 8).x + 2, centre(8, 8).z, 0, 2);
    presence.tick();
    a.take();
    mono += IDLE_AFTER_MS - 1;
    presence.tick();
    expect(a.take()).toEqual([]);
    mono += 1;
    presence.tick();
    expect(a.take()).toEqual([
      {
        type: 'UPDATE',
        tick: Math.floor(wall / TICK_MS) % 256,
        movers: [
          {
            slot: 1,
            x: quantise(centre(8, 8).x + 2),
            z: quantise(centre(8, 8).z),
            heading: 0,
            state: 0,
          },
        ],
      },
    ]);
    mono += 10_000;
    presence.tick();
    expect(a.take()).toEqual([]);
    b.moveTo(centre(8, 8).x + 3, centre(8, 8).z, 0, 2);
    presence.tick();
    expect((a.take()[0] as { movers: { state: number }[] }).movers[0].state).toBe(2);
  });

  it('an ENTER after the idle timeout already shows idle, and the authority is left alone', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(b);
    b.moveTo(centre(8, 8).x + 2, centre(8, 8).z, 0, 2);
    mono += IDLE_AFTER_MS;
    const c = player(3, centre(8, 8).x + 3, centre(8, 8).z);
    join(c);
    const entered = c.take().find((m) => (m as { slot?: number }).slot === 1);
    expect(entered).toMatchObject({ type: 'ENTER', state: 0 });
    expect(b.character.motion).toBe(2);
  });
});

describe('SLEEP', () => {
  it('goes to every viewer that sees the sleeper, with slot and position, before anything else', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(b);
    const far = player(3, centre(1, 1).x, centre(1, 1).z);
    join(far);
    for (const p of [a, b, far]) p.take();
    b.character.validator = {
      authority: { x: quantise(centre(8, 8).x + 1), z: quantise(centre(8, 8).z), heading: 9 },
    } as AwakeCharacter['validator'];
    presence.slept(b.character);
    expect(a.take()).toEqual([
      {
        type: 'SLEEP',
        slot: 1,
        x: quantise(centre(8, 8).x + 1),
        z: quantise(centre(8, 8).z),
        heading: 9,
      },
    ]);
    expect(far.take()).toEqual([]);
    expect(b.take()).toEqual([]);
    presence.tick();
    expect(a.take()).toEqual([]);
  });

  it('a sleeper is forgotten: no later LEAVE, UPDATE or ENTER mentions it', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(b);
    a.take();
    presence.slept(b.character);
    a.take();
    b.moveTo(centre(1, 1).x, centre(1, 1).z);
    a.moveTo(centre(8, 8).x + 3, centre(8, 8).z);
    presence.tick();
    expect(a.take()).toEqual([]);
  });

  it('a slot freed by SLEEP is reused with an ENTER that follows the SLEEP', () => {
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    join(a);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(b);
    a.take();
    presence.slept(b.character);
    const c = player(3, centre(8, 8).x + 2, centre(8, 8).z);
    c.character = Object.assign(c.character, { slot: 1 });
    join(c);
    expect(a.take().map((m) => `${m.type}${(m as { slot: number }).slot}`)).toEqual([
      'SLEEP1',
      'ENTER1',
    ]);
  });
});

describe('an unencodable revision (a poisoned row)', () => {
  it('is never announced, logged once per id, and never stops a neighbour', () => {
    const logs: string[] = [];
    presence = new Presence({
      store: fx.store,
      mono: () => mono,
      wall: () => wall,
      log: (m) => logs.push(m),
    });
    const a = player(1, centre(8, 8).x, centre(8, 8).z);
    const b = player(2, centre(8, 8).x + 1, centre(8, 8).z);
    join(a);
    presence.profile(a.character, 268435456);
    expect(() => join(b)).not.toThrow();
    expect(b.take()).toEqual([]);
    const c = player(3, centre(8, 8).x + 2, centre(8, 8).z);
    join(c);
    expect(c.take().map((m) => (m as { slot: number }).slot)).toEqual([1]);
    expect(logs).toHaveLength(1);
    presence.profile(a.character, 1.5);
    const d = player(4, centre(8, 8).x + 3, centre(8, 8).z);
    expect(() => join(d)).not.toThrow();
    expect(logs).toHaveLength(1);
  });
});
