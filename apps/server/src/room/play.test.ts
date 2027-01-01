import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeAppearance, renderableAppearance } from '@stansworld/characters';
import { frame, lookBytes, makeFixture, moveTo, catalog, type Fixture } from './kit';

let fx: Fixture;
beforeEach(() => {
  fx = makeFixture();
});
afterEach(() => fx.close());

const reject = (reason: number) => ({ type: 'REJECT', reason });
const appearanceMsg = (n: number) => frame({ type: 'APPEARANCE', code: lookBytes(n) });
const rename = (name: string) => frame({ type: 'RENAME', name });

describe('MOVE', () => {
  it('an accepted MOVE becomes the authority and gets no reply', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    session.receive(moveTo(150.25, 300.25, 12, 2));
    expect(sink.messages).toEqual([]);
    expect(fx.room.awakeById.get(c.id)!.validator.authority).toEqual({
      x: 9616,
      z: 19216,
      heading: 12,
    });
    expect(fx.room.awakeById.get(c.id)!.motion).toBe(2);
  });

  it('a too-fast MOVE is answered with a 6-byte CORRECT carrying the authority', () => {
    const c = fx.character(1, 'Ann', 150, 300, 9);
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    session.receive(moveTo(160, 300, 0, 1));
    expect(sink.messages).toEqual([{ type: 'CORRECT', x: 9600, z: 19200, heading: 9 }]);
    expect(sink.frames).toEqual([6]);
  });

  it('MOVEs are dropped silently over 20/s with a burst of 40: the 40th is taken, the 41st is not', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    for (let i = 0; i < 39; i++) session.receive(moveTo(150, 300, 0, 0));
    session.receive(moveTo(150.25, 300, 0, 0));
    expect(fx.room.awakeById.get(c.id)!.validator.authority.x).toBe(9616);
    session.receive(moveTo(150.5, 300, 0, 0));
    expect(fx.room.awakeById.get(c.id)!.validator.authority.x).toBe(9616);
    expect(sink.types()).toEqual(['WELCOME']);

    // 50 ms refills exactly one token at 20 per second.
    fx.clock.advance(50);
    session.receive(moveTo(150.5, 300, 0, 0));
    expect(fx.room.awakeById.get(c.id)!.validator.authority.x).toBe(9632);
    session.receive(moveTo(150.75, 300, 0, 0));
    expect(fx.room.awakeById.get(c.id)!.validator.authority.x).toBe(9632);
    expect(fx.room.awakeCount).toBe(1);
  });

  it('the move limit follows the monotonic clock, not the wall clock', () => {
    const c = fx.character(1, 'Ann');
    const { session } = fx.join(1, c.id);
    for (let i = 0; i < 40; i++) session.receive(moveTo(150, 300, 0, 0));
    fx.clock.set(fx.clock.now() + 3_600_000);
    session.receive(moveTo(150.25, 300, 0, 0));
    expect(fx.room.awakeById.get(c.id)!.validator.authority.x).toBe(9600);
  });
});

describe('PING', () => {
  it('echoes t and answers the wall-clock server time', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    fx.clock.advance(2500);
    session.receive(frame({ type: 'PING', t: 3_000_000_005 }));
    expect(sink.messages).toEqual([{ type: 'PONG', t: 3000000005, serverTime: 1893456002500 }]);
  });
});

describe('APPEARANCE', () => {
  it('saves a valid look, bumps the revision once in the same write, and echoes PROFILE', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    fx.clock.advance(3000);
    let revisionWhenSent = 0;
    sink.onSend = () => {
      revisionWhenSent = fx.store.getCharacter(c.id)!.revision;
    };
    session.receive(appearanceMsg(2));
    const expected = encodeAppearance(renderableAppearance(catalog, lookBytes(2)));
    expect(sink.messages).toEqual([
      { type: 'PROFILE', id: c.id, revision: 2, name: 'Ann', appearance: expected },
    ]);
    expect(revisionWhenSent).toBe(2);
    const row = fx.store.getCharacter(c.id)!;
    expect(Array.from(row.appearance)).toEqual(Array.from(lookBytes(2)));
    expect(row.lastActiveAt).toBe(1893456003000);
  });

  it('refuses an invalid catalog id with REJECT(catalog): nothing saved, no revision bump, no token spent', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    const bad = Uint8Array.from({ length: 24 }, (_, i) => (i < 19 ? 255 : 0));
    for (let i = 0; i < 10; i++) session.receive(frame({ type: 'APPEARANCE', code: bad }));
    expect(sink.messages).toEqual(Array.from({ length: 10 }, () => reject(1)));
    const row = fx.store.getCharacter(c.id)!;
    expect(row.revision).toBe(1);
    expect(Array.from(row.appearance)).toEqual(Array.from(lookBytes(1)));
    // All four tokens are still there.
    for (let n = 2; n <= 5; n++) session.receive(appearanceMsg(n));
    expect(sink.messages.slice(10).map((m) => m.type)).toEqual(Array(4).fill('PROFILE'));
  });

  it('allows 4 changes in a burst, refuses the 5th with REJECT(rate), and refills 4 per second', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    for (let n = 2; n <= 5; n++) session.receive(appearanceMsg(n));
    session.receive(appearanceMsg(6));
    expect(sink.messages.map((m) => m.type)).toEqual([
      'PROFILE',
      'PROFILE',
      'PROFILE',
      'PROFILE',
      'REJECT',
    ]);
    expect(sink.messages[4]).toEqual(reject(2));
    expect(fx.store.getCharacter(c.id)!.revision).toBe(5);
    fx.clock.advance(249);
    session.receive(appearanceMsg(6));
    expect(sink.messages.at(-1)).toEqual(reject(2));
    expect(fx.store.getCharacter(c.id)!.revision).toBe(5);
    fx.clock.advance(1);
    session.receive(appearanceMsg(6));
    expect(sink.messages.at(-1)).toMatchObject({ type: 'PROFILE', revision: 6 });
  });

  it('a repeat of the current look is accepted for free: no bump, no token, and it is activity', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    fx.clock.advance(100_000);
    for (let i = 0; i < 6; i++) session.receive(appearanceMsg(1));
    expect(sink.messages.map((m) => m.type)).toEqual(Array(6).fill('PROFILE'));
    expect(fx.store.getCharacter(c.id)!.revision).toBe(1);
    fx.clock.advance(19_999);
    fx.room.advance(fx.clock.monotonic());
    expect(fx.room.awakeCount).toBe(1);
  });
});

describe('RENAME', () => {
  it('saves a valid name, bumps the revision and echoes PROFILE with the trimmed name', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    session.receive(rename('  Anna  '));
    expect(sink.messages).toEqual([
      { type: 'PROFILE', id: c.id, revision: 2, name: 'Anna', appearance: lookBytes(1) },
    ]);
    expect(fx.store.getCharacter(c.id)!.name).toBe('Anna');
  });

  it('refuses blocked, too short, too long and empty names with REJECT(name), saving nothing', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    const bad = ['Sh1t', 'A', '', 'x'.repeat(32), '<b>', '   '];
    for (const name of bad) session.receive(rename(name));
    expect(sink.messages).toEqual(bad.map(() => reject(0)));
    expect(fx.store.getCharacter(c.id)).toMatchObject({ name: 'Ann', revision: 1 });
    // The bucket was not spent by the refusals.
    session.receive(rename('Anna'));
    expect(sink.messages.at(-1)).toMatchObject({ type: 'PROFILE', revision: 2 });
  });

  it('allows one change per 10 s: 9999 ms is REJECT(rate), 10000 ms is accepted', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    session.receive(rename('Anna'));
    sink.clear();
    fx.clock.advance(9999);
    session.receive(rename('Annie'));
    expect(sink.messages).toEqual([reject(2)]);
    expect(fx.store.getCharacter(c.id)).toMatchObject({ name: 'Anna', revision: 2 });
    fx.clock.advance(1);
    session.receive(rename('Annie'));
    expect(sink.messages.at(-1)).toMatchObject({ type: 'PROFILE', revision: 3, name: 'Annie' });
  });

  it('the limit is per player, across that player’s sessions and characters', () => {
    const a = fx.character(1, 'Ann');
    const b = fx.character(2, 'Bob');
    const one = fx.join(1, a.id);
    const two = fx.join(2, b.id);
    one.session.receive(rename('Anna'));
    two.sink.clear();
    two.session.receive(rename('Bobby'));
    expect(two.sink.messages.map((m) => m.type)).toEqual(['PROFILE']);
    one.sink.clear();
    one.session.receive(rename('Annie'));
    expect(one.sink.messages).toEqual([reject(2)]);
  });
});

describe('PROFILE_REQ', () => {
  it('serves the requester’s own characters only, once each, and nothing else', () => {
    const mine = fx.character(1, 'Ann');
    const other = fx.character(1, 'Ann2');
    const foreign = fx.character(2, 'Bob');
    const { session, sink } = fx.join(1, mine.id);
    sink.clear();
    session.receive(
      frame({ type: 'PROFILE_REQ', ids: [mine.id, other.id, foreign.id, 9999, mine.id] }),
    );
    expect(sink.messages).toEqual([
      { type: 'PROFILE', id: mine.id, revision: 1, name: 'Ann', appearance: lookBytes(1) },
      { type: 'PROFILE', id: other.id, revision: 1, name: 'Ann2', appearance: lookBytes(1) },
    ]);
  });

  it('does not serve an expired character of its own', () => {
    const mine = fx.character(1, 'Ann');
    const old = fx.character(1, 'Old');
    fx.clock.advance(7 * 24 * 3_600_000 - 1);
    fx.store.wakeCharacter(new Uint8Array(32).fill(1), mine.id);
    fx.store.sleepCharacter(mine.id, { x: 150, z: 300, heading: 0 });
    const { session, sink } = fx.connect(1);
    session.receive(frame({ type: 'HELLO', version: 1, characterId: mine.id }));
    sink.clear();
    fx.clock.advance(1);
    session.receive(frame({ type: 'PROFILE_REQ', ids: [old.id, mine.id] }));
    expect(sink.messages.map((m) => (m.type === 'PROFILE' ? m.id : m.type))).toEqual([mine.id]);
  });

  it('is limited to 4 requests per second; the extra ones are dropped', () => {
    const c = fx.character(1, 'Ann');
    const { session, sink } = fx.join(1, c.id);
    sink.clear();
    for (let i = 0; i < 6; i++) session.receive(frame({ type: 'PROFILE_REQ', ids: [c.id] }));
    expect(sink.messages).toHaveLength(4);
    fx.clock.advance(250);
    session.receive(frame({ type: 'PROFILE_REQ', ids: [c.id] }));
    expect(sink.messages).toHaveLength(5);
  });
});
