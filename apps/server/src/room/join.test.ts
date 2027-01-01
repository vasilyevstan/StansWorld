import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CharacterState } from '../store';
import { frame, hello, makeFixture, moveTo, resume, type Fixture } from './kit';

let fx: Fixture;
beforeEach(() => {
  fx = makeFixture();
});
afterEach(() => fx.close());

const bye = (reason: number) => [{ type: 'BYE', reason }];

describe('HELLO: wake', () => {
  it('wakes a sleeping character and answers one 29-byte WELCOME with real values', () => {
    const c = fx.character(1, 'Ann', 150, 300, 7);
    fx.clock.advance(5000);
    const { session, sink } = fx.join(1, c.id);

    expect(sink.messages).toEqual([
      {
        type: 'WELCOME',
        version: 1,
        slot: 0,
        epoch: fx.store.worldEpochMs,
        serverTime: 1893456005000,
        seed: fx.store.worldSeed,
        worldHash: fx.room.worldHash,
        spawnX: 9600,
        spawnZ: 19200,
        spawnHeading: 7,
        tickRate: 10,
      },
    ]);
    // 29 B WELCOME + 25 empty CELLs of 4 B each, in one frame.
    expect(sink.frames).toEqual([129]);
    expect(fx.room.worldHash).toBe(1959417345);
    expect(session.state).toBe('active');
    const row = fx.store.getCharacter(c.id)!;
    expect(row.state).toBe(CharacterState.awake);
    expect(row.lastActiveAt).toBe(1893456005000);
  });

  it('puts a character on the nearest walkable spot when its saved spot is blocked, saving it before WELCOME', () => {
    // (100, 300) is inside the capsule's blocked circle of the test world.
    const c = fx.character(1, 'Ann', 100, 300, 0);
    const c2 = fx.connect(1);
    let savedWhenSent: { x: number; z: number } | undefined;
    c2.sink.onSend = () => {
      const r = fx.store.getCharacter(c.id)!;
      savedWhenSent = { x: r.x, z: r.z };
    };
    c2.session.receive(hello(c.id));
    const welcome = c2.sink.last('WELCOME');
    expect(welcome.spawnX).not.toBe(6400);
    expect(savedWhenSent).toBeDefined();
    expect(savedWhenSent).not.toEqual({ x: 100, z: 300 });
    const row = fx.store.getCharacter(c.id)!;
    expect(savedWhenSent).toEqual({ x: row.x, z: row.z });
    expect(welcome.spawnX).toBe(Math.round(row.x * 64));
    expect(welcome.spawnZ).toBe(Math.round(row.z * 64));
  });

  it('refuses a wrong protocol version with BYE(version), closing the socket', () => {
    const c = fx.character(1, 'Ann');
    const other = fx.connect(1);
    other.session.receive(hello(c.id, 2));
    expect(other.sink.messages).toEqual(bye(4));
    expect(other.sink.closed).toBe(1);
  });

  it('answers BYE(version) before touching the database', () => {
    const c = fx.character(1, 'Ann');
    const a = fx.connect(1);
    a.session.receive(hello(c.id, 2));
    expect(a.sink.messages).toEqual(bye(4));
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
  });

  it('answers BYE(unavailable) for unknown, foreign and deleted characters, without waking', () => {
    const mine = fx.character(1, 'Ann');
    fx.character(2, 'Bob');
    const bobs = fx.store.listCharacters(new Uint8Array(32).fill(2))[0];
    const gone = fx.character(1, 'Gone');
    expect(fx.store.deleteAsleepCharacter(new Uint8Array(32).fill(1), gone.id)).toBe('deleted');

    for (const id of [9999, bobs.id, gone.id, 0, 268435455]) {
      const c = fx.connect(1);
      c.session.receive(hello(id));
      expect(c.sink.messages, `id ${id}`).toEqual(bye(5));
      expect(c.sink.closed).toBe(1);
    }
    expect(fx.store.getCharacter(bobs.id)!.state).toBe(CharacterState.asleep);
    expect(fx.store.getCharacter(mine.id)!.state).toBe(CharacterState.asleep);
    expect(fx.room.awakeCount).toBe(0);
  });

  it('refuses an expired character at exactly the TTL and wakes it one millisecond earlier', () => {
    const ttl = 7 * 24 * 3_600_000;
    const c = fx.character(1, 'Ann');
    fx.clock.advance(ttl - 1);
    const ok = fx.join(1, c.id);
    expect(ok.sink.types()).toEqual(['WELCOME']);
    ok.session.receive(frame({ type: 'SLEEP' }));

    const d = fx.character(2, 'Bob');
    fx.clock.advance(ttl);
    const late = fx.join(2, d.id);
    expect(late.sink.messages).toEqual(bye(5));
    expect(fx.store.getCharacter(d.id)!.state).toBe(CharacterState.asleep);
  });
});

describe('HELLO: limits and the one-awake rule', () => {
  it('answers BYE(full) at maxAwake and admits one below it', () => {
    fx.close();
    fx = makeFixture({ room: { config: { maxAwake: 2 } } });
    const ids = [1, 2, 3].map((p) => fx.character(p, `P${p}`).id);
    const a = fx.join(1, ids[0]);
    const b = fx.join(2, ids[1]);
    expect(a.sink.types()).toEqual(['WELCOME']);
    expect(b.sink.types()).toEqual(['WELCOME']);
    expect(b.sink.last('WELCOME').slot).toBe(1);

    const c = fx.join(3, ids[2]);
    expect(c.sink.messages).toEqual(bye(2));
    expect(fx.store.getCharacter(ids[2])!.state).toBe(CharacterState.asleep);

    a.session.receive(frame({ type: 'SLEEP' }));
    const again = fx.join(3, ids[2]);
    expect(again.sink.last('WELCOME').slot).toBe(0);
  });

  it('answers BYE(busy) to a second character of a player whose first has a live socket', () => {
    const first = fx.character(1, 'Ann');
    const second = fx.character(1, 'Ann2');
    const a = fx.join(1, first.id);
    const b = fx.join(1, second.id);
    expect(a.sink.types()).toEqual(['WELCOME']);
    expect(b.sink.messages).toEqual(bye(1));
    expect(fx.store.getCharacter(second.id)!.state).toBe(CharacterState.asleep);
    expect(fx.room.awakeCount).toBe(1);
  });

  it('answers BYE(busy) to the same character on a second live socket', () => {
    const c = fx.character(1, 'Ann');
    fx.join(1, c.id);
    const b = fx.join(1, c.id);
    expect(b.sink.messages).toEqual(bye(1));
  });

  it('puts the player’s other character in grace to sleep (saved) before waking the new one', () => {
    const first = fx.character(1, 'Ann', 150, 300);
    const second = fx.character(1, 'Ann2', 160, 310);
    const a = fx.join(1, first.id);
    a.session.receive(moveTo(150.5, 300));
    fx.clock.advance(2000);
    a.session.disconnected();
    fx.clock.advance(3000);
    const b = fx.join(1, second.id);
    expect(b.sink.types()).toEqual(['WELCOME']);
    const row = fx.store.getCharacter(first.id)!;
    expect(row.state).toBe(CharacterState.asleep);
    expect(row.x).toBe(150.5);
    expect(row.lastActiveAt).toBe(1893456005000);
    expect(b.sink.last('WELCOME').slot).toBe(0);
    expect(fx.room.awakeCount).toBe(1);
  });

  it('a second sleep write for the retired character is never attempted: the wake commits once', () => {
    const first = fx.character(1, 'Ann', 150, 300);
    const second = fx.character(1, 'Ann2', 160, 310);
    const a = fx.join(1, first.id);
    a.session.disconnected();
    fx.clock.advance(3000);
    const attempts: number[] = [];
    const real = fx.store.sleepCharacter;
    fx.store.sleepCharacter = (id) => {
      attempts.push(id);
      throw new Error('a second sleep write was attempted');
    };
    try {
      const b = fx.join(1, second.id);
      expect(b.sink.types()).toEqual(['WELCOME']);
      expect(attempts).toEqual([]);
      expect(fx.room.awakeById.has(first.id)).toBe(false);
      expect(fx.room.awakeById.has(second.id)).toBe(true);
      expect(fx.store.getCharacter(first.id)!.state).toBe(CharacterState.asleep);
      expect(fx.store.getCharacter(second.id)!.state).toBe(CharacterState.awake);
    } finally {
      fx.store.sleepCharacter = real;
    }
  });

  it('counts the freed grace slot when the world is otherwise full', () => {
    fx.close();
    fx = makeFixture({ room: { config: { maxAwake: 1 } } });
    const first = fx.character(1, 'Ann');
    const second = fx.character(1, 'Ann2');
    const a = fx.join(1, first.id);
    a.session.disconnected();
    const b = fx.join(1, second.id);
    expect(b.sink.types()).toEqual(['WELCOME']);
  });

  it('leaves the grace character untouched when the new wake is refused', () => {
    fx.close();
    fx = makeFixture({ room: { config: { maxAwake: 1 } } });
    const first = fx.character(1, 'Ann');
    const second = fx.character(1, 'Ann2');
    const other = fx.character(2, 'Bob');
    fx.join(2, other.id);
    const a = fx.connect(1);
    a.session.receive(hello(first.id));
    expect(a.sink.messages).toEqual(bye(2));
    const b = fx.connect(1);
    b.session.receive(hello(second.id));
    expect(b.sink.messages).toEqual(bye(2));
  });
});

describe('takeover and RESUME', () => {
  it('HELLO in grace takes the character over: position unchanged, no full check, activity kept', () => {
    fx.close();
    fx = makeFixture({ room: { config: { maxAwake: 1 } } });
    const c = fx.character(1, 'Ann', 150, 300);
    const a = fx.join(1, c.id);
    a.session.receive(moveTo(150.25, 300));
    const lastActive = fx.store.getCharacter(c.id)!.lastActiveAt;
    fx.clock.advance(10_000);
    a.session.disconnected();
    fx.clock.advance(4999);
    const b = fx.join(1, c.id);
    const w = b.sink.last('WELCOME');
    expect(w.slot).toBe(0);
    expect(w.spawnX).toBe(9616);
    expect(w.spawnZ).toBe(19200);
    expect(fx.store.getCharacter(c.id)!.lastActiveAt).toBe(lastActive);
    // Activity was not reset: 120 s after the MOVE (not after the takeover) it sleeps.
    const base = fx.clock.monotonic();
    fx.clock.advance(120_000 - 14_999 - 1);
    fx.room.advance(base + 120_000 - 14_999 - 1);
    expect(fx.room.awakeCount).toBe(1);
    fx.clock.advance(1);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeCount).toBe(0);
  });

  it('RESUME inside the grace window: 14999 ms works, 15000 ms is BYE(asleep)', () => {
    const c = fx.character(1, 'Ann');
    const a = fx.join(1, c.id);
    a.session.disconnected();
    fx.clock.advance(14_999);
    const b = fx.connect(1);
    b.session.receive(resume(c.id));
    expect(b.sink.types()).toEqual(['WELCOME']);
    b.session.disconnected();

    fx.clock.advance(15_000);
    const late = fx.connect(1);
    late.session.receive(resume(c.id));
    expect(late.sink.messages).toEqual(bye(0));
  });

  it('RESUME refusals: asleep, busy, unavailable', () => {
    const c = fx.character(1, 'Ann');
    const asleep = fx.connect(1);
    asleep.session.receive(resume(c.id));
    expect(asleep.sink.messages).toEqual(bye(0));

    fx.join(1, c.id);
    const busy = fx.connect(1);
    busy.session.receive(resume(c.id));
    expect(busy.sink.messages).toEqual(bye(1));

    const foreign = fx.connect(2);
    foreign.session.receive(resume(c.id));
    expect(foreign.sink.messages).toEqual(bye(5));
    const unknown = fx.connect(1);
    unknown.session.receive(resume(123456));
    expect(unknown.sink.messages).toEqual(bye(5));
    const version = fx.connect(1);
    version.session.receive(resume(c.id, 0));
    expect(version.sink.messages).toEqual(bye(4));
  });

  it('RESUME of an expired character is unavailable, and one TTL-1 ms after sleeping is asleep', () => {
    const ttl = 7 * 24 * 3_600_000;
    const c = fx.character(1, 'Ann');
    const a = fx.join(1, c.id);
    a.session.disconnected();
    fx.clock.advance(15_000);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeCount).toBe(0);
    fx.clock.advance(ttl - 1);
    const near = fx.connect(1);
    near.session.receive(resume(c.id));
    expect(near.sink.messages).toEqual(bye(0));
    fx.clock.advance(1);
    const b = fx.connect(1);
    b.session.receive(resume(c.id));
    expect(b.sink.messages).toEqual(bye(5));
  });
});

describe('first frame', () => {
  it('must arrive within 5 s: 4999 ms is still open, 5000 ms closes', () => {
    const a = fx.connect(1);
    fx.room.advance(fx.clock.monotonic() + 4999);
    expect(a.session.state).toBe('awaiting');
    expect(a.sink.closed).toBe(0);
    fx.room.advance(fx.clock.monotonic() + 5000);
    expect(a.session.state).toBe('closed');
    expect(a.sink.closed).toBe(1);
    expect(a.sink.messages).toEqual([]);
  });

  it('closes a session whose first message is not HELLO or RESUME', () => {
    for (const first of [
      moveTo(1, 1),
      frame({ type: 'HEARTBEAT' }),
      frame({ type: 'PING', t: 1 }),
    ]) {
      const a = fx.connect(1);
      a.session.receive(first);
      expect(a.session.state).toBe('closed');
      expect(a.sink.closed).toBe(1);
      expect(a.sink.messages).toEqual([]);
    }
  });

  it('closes a joined session that sends HELLO again', () => {
    const c = fx.character(1, 'Ann');
    const a = fx.join(1, c.id);
    a.sink.clear();
    a.session.receive(hello(c.id));
    expect(a.session.state).toBe('closed');
    expect(a.sink.messages).toEqual([]);
    expect(fx.room.awakeById.get(c.id)?.session).toBeUndefined();
  });
});

describe('malformed frames close the session with no reply', () => {
  const cases: [string, unknown][] = [
    ['an empty frame', new Uint8Array(0)],
    ['an unknown opcode', Uint8Array.of(99)],
    ['a server-only opcode (WELCOME)', Uint8Array.of(1 + 10)],
    ['a server-only opcode (PONG)', Uint8Array.of(12)],
    ['a server-only opcode (BYE)', Uint8Array.of(13)],
    ['a reserved opcode', Uint8Array.of(240)],
    ['a bad varint', Uint8Array.of(7, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80)],
    ['a frame over 256 bytes', new Uint8Array(257).fill(4)],
    ['a truncated HELLO', Uint8Array.of(1, 1)],
    ['trailing bytes after PING', Uint8Array.of(10, 1, 2, 3, 4, 5, 6, 7, 8, 9)],
    ['a string instead of bytes', 'hello'],
    ['null', null],
    ['an ArrayBuffer', new ArrayBuffer(4)],
  ];
  for (const [name, bad] of cases) {
    it(`${name} while awaiting`, () => {
      const a = fx.connect(1);
      a.session.receive(bad as Uint8Array);
      expect(a.session.state).toBe('closed');
      expect(a.sink.closed).toBe(1);
      expect(a.sink.messages).toEqual([]);
    });
  }

  it('reserved state bits in a MOVE close a joined session without a reply; the character stands in grace', () => {
    const c = fx.character(1, 'Ann');
    const a = fx.join(1, c.id);
    a.sink.clear();
    const bad = frame({ type: 'MOVE', x: 9600, z: 19200, heading: 0, state: 1 });
    bad[bad.length - 1] = 0b1000_0001;
    a.session.receive(bad);
    expect(a.session.state).toBe('closed');
    expect(a.sink.messages).toEqual([]);
    expect(fx.room.awakeById.get(c.id)!.session).toBeUndefined();
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.awake);
  });

  it('a frame with a valid message before a bad one applies nothing', () => {
    const c = fx.character(1, 'Ann');
    const a = fx.connect(1);
    const good = hello(c.id);
    const both = new Uint8Array(good.length + 1);
    both.set(good);
    both[good.length] = 99;
    a.session.receive(both);
    expect(a.session.state).toBe('closed');
    expect(fx.store.getCharacter(c.id)!.state).toBe(CharacterState.asleep);
  });
});
