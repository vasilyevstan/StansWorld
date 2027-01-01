import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '@stansworld/protocol';
import { INACTIVE_TTL_MS } from '../expiry';
import { Presence } from './presence';
import {
  expectQuiet,
  frame,
  lookBytes,
  makeFixture,
  type Fixture,
  type RecordingSink,
} from './kit';

// Plan section 6, profiles: PROFILE_REQ is answered for the requester's own characters and for
// whatever the session has been told about (awake players it sees, sleepers in its cells); a name
// or look change is pushed to the viewers that know the character; a row the wire cannot carry is
// skipped and logged once, never thrown.

let fx: Fixture;
beforeEach(() => {
  fx = makeFixture();
});
afterEach(() => fx.close());

type Profile = Extract<ServerMessage, { type: 'PROFILE' }>;
const profiles = (sink: RecordingSink): Profile[] =>
  sink.all.filter((m) => m.type === 'PROFILE') as Profile[];
const req = (...ids: number[]) => frame({ type: 'PROFILE_REQ', ids });
const VARINT_MAX = 268435455;

function sql(text: string): void {
  const db = new DatabaseSync(fx.tmp.file('stansworld.sqlite'));
  try {
    db.exec(text);
  } finally {
    db.close();
  }
}

// A cell three cells away from (150, 300): outside the 5 x 5 block a client follows.
const FAR_X = 150 + 64 * 3;

describe('PROFILE_REQ for what the session knows', () => {
  it('answers for an awake player the session sees', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 153, 300);
    fx.join(1, a.id);
    const viewer = fx.join(2, b.id);
    viewer.sink.clear();
    viewer.session.receive(req(a.id));
    expect(profiles(viewer.sink)).toEqual([
      { type: 'PROFILE', id: a.id, revision: 1, name: 'Ann', appearance: lookBytes(1) },
    ]);
  });

  it('answers for a sleeper listed in one of its cells, and only for a listed one', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    const unlisted = fx.character(3, 'Cy', 161, 300);
    fx.room.refreshSleeper(bob.id);
    const { session, sink } = fx.join(1, me.id);
    sink.clear();
    session.receive(req(bob.id, unlisted.id));
    expect(profiles(sink).map((p) => [p.id, p.name])).toEqual([[bob.id, 'Bob']]);
  });

  it('is silent, and identical, for a far sleeper, a far awake player and an unknown id', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const sleeper = fx.character(2, 'Far', FAR_X, 300);
    const awake = fx.character(3, 'Away', FAR_X, 300);
    fx.room.refreshSleeper(sleeper.id);
    fx.join(3, awake.id);
    const { session, sink } = fx.join(1, me.id);
    expect(sink.all.some((m) => m.type === 'ENTER')).toBe(false);
    sink.clear();
    session.receive(req(sleeper.id, awake.id, 9999));
    expect(sink.all).toEqual([]);
    expect(session.state).toBe('active');
  });

  it('serves a listed sleeper until its last_active_at + TTL, and not from that instant', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    sql(
      `UPDATE characters SET last_active_at = ${fx.clock.now() - INACTIVE_TTL_MS + 1000} WHERE id = ${bob.id}`,
    );
    fx.room.refreshSleeper(bob.id);
    const { session, sink } = fx.join(1, me.id);
    fx.clock.advance(999);
    sink.clear();
    session.receive(req(bob.id));
    expect(profiles(sink)).toHaveLength(1);
    fx.clock.advance(1);
    sink.clear();
    session.receive(req(bob.id));
    expect(profiles(sink)).toEqual([]);
  });

  it('answers 48 known ids in one request, in request order', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const ids = Array.from({ length: 48 }, (_, i) => {
      const c = fx.character(2 + (i % 40), `S${i}`, 100 + i, 300);
      fx.room.refreshSleeper(c.id);
      return c.id;
    });
    const { session, sink } = fx.join(1, me.id);
    sink.clear();
    const reversed = [...ids].reverse();
    session.receive(req(...reversed));
    expect(profiles(sink).map((p) => p.id)).toEqual(reversed);
  });

  it('draws on the same 4 per second limit as the own-character requests', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    fx.room.refreshSleeper(bob.id);
    const { session, sink } = fx.join(1, me.id);
    sink.clear();
    for (let i = 0; i < 6; i++) session.receive(req(bob.id));
    expect(profiles(sink)).toHaveLength(4);
    fx.clock.advance(250);
    session.receive(req(bob.id));
    expect(profiles(sink)).toHaveLength(5);
  });
});

describe('PROFILE pushed when a name or look changes', () => {
  it('sends an awake player’s edit to the viewers that see it, once, and not to others', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 153, 300);
    const c = fx.character(3, 'Cy', FAR_X, 300);
    const editor = fx.join(1, a.id);
    const viewer = fx.join(2, b.id);
    const away = fx.join(3, c.id);
    for (const s of [editor, viewer, away]) s.sink.clear();
    editor.session.receive(frame({ type: 'RENAME', name: 'Anne' }));
    const renamed: Profile = {
      type: 'PROFILE',
      id: a.id,
      revision: 2,
      name: 'Anne',
      appearance: lookBytes(1),
    };
    expect(profiles(editor.sink)).toEqual([renamed]);
    expect(profiles(viewer.sink)).toEqual([renamed]);
    expect(profiles(away.sink)).toEqual([]);

    viewer.sink.clear();
    editor.session.receive(frame({ type: 'APPEARANCE', code: lookBytes(2) }));
    expect(profiles(viewer.sink)).toEqual([{ ...renamed, revision: 3, appearance: lookBytes(2) }]);
  });

  it('pushes nothing for an edit that changes nothing', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 153, 300);
    const editor = fx.join(1, a.id);
    const viewer = fx.join(2, b.id);
    viewer.sink.clear();
    editor.sink.clear();
    editor.session.receive(frame({ type: 'RENAME', name: 'Ann' }));
    expect(profiles(editor.sink)).toHaveLength(1);
    expect(profiles(viewer.sink)).toEqual([]);
  });

  it('sends an edited sleeper to the sessions listing it, once per revision', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    const far = fx.character(3, 'Dan', FAR_X + 64 * 2, 300);
    fx.room.refreshSleeper(bob.id);
    const watcher = fx.join(1, me.id);
    const stranger = fx.join(3, far.id);
    watcher.sink.clear();
    stranger.sink.clear();
    fx.store.updateCharacter(bob.id, { name: 'Bobby' });
    fx.room.refreshSleeper(bob.id);
    fx.room.refreshSleeper(bob.id);
    expect(profiles(watcher.sink)).toEqual([
      { type: 'PROFILE', id: bob.id, revision: 2, name: 'Bobby', appearance: lookBytes(1) },
    ]);
    expect(profiles(stranger.sink)).toEqual([]);

    fx.store.updateCharacter(bob.id, { appearance: lookBytes(2) });
    fx.room.refreshSleeper(bob.id);
    expect(profiles(watcher.sink).map((p) => p.revision)).toEqual([2, 3]);
    expectQuiet(fx.room);
  });

  it('pushes nothing when a listed sleeper only moves (its revision is unchanged)', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    fx.room.refreshSleeper(bob.id);
    const watcher = fx.join(1, me.id);
    watcher.sink.clear();
    sql(`UPDATE characters SET x = 170 WHERE id = ${bob.id}`);
    fx.room.refreshSleeper(bob.id);
    expect(profiles(watcher.sink)).toEqual([]);
  });

  it('pushes nothing for an expired sleeper that is edited while still listed', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const bob = fx.character(2, 'Bob', 160, 300);
    sql(
      `UPDATE characters SET last_active_at = ${fx.clock.now() - INACTIVE_TTL_MS + 1000} WHERE id = ${bob.id}`,
    );
    fx.room.refreshSleeper(bob.id);
    const watcher = fx.join(1, me.id);
    fx.clock.advance(1000);
    watcher.sink.clear();
    fx.store.updateCharacter(bob.id, { name: 'Bobby' });
    fx.room.refreshSleeper(bob.id);
    expect(profiles(watcher.sink)).toEqual([]);
  });

  it('pushes nothing for a sleeper that was created or deleted', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const watcher = fx.join(1, me.id);
    watcher.sink.clear();
    const bob = fx.character(2, 'Bob', 160, 300);
    fx.room.refreshSleeper(bob.id);
    expect(profiles(watcher.sink)).toEqual([]);
  });
});

describe('a row the wire cannot carry', () => {
  it('Presence.knows is false for a viewer it never attached', () => {
    const presence = new Presence({ store: fx.store, mono: () => 0, wall: () => 0 });
    expect(presence.knows(9, 1)).toBe(false);
  });

  it('is skipped and logged once in a PROFILE_REQ; the valid ids of the request are answered', () => {
    const me = fx.character(1, 'Ann', 150, 300);
    const big = fx.character(1, 'Big', 151, 300);
    const frac = fx.character(1, 'Frac', 152, 300);
    sql(`UPDATE characters SET revision = ${VARINT_MAX + 1} WHERE id = ${big.id}`);
    sql(`UPDATE characters SET revision = 1.5 WHERE id = ${frac.id}`);
    const { session, sink } = fx.join(1, me.id);
    sink.clear();
    expect(() => session.receive(req(big.id, frac.id, me.id))).not.toThrow();
    expect(profiles(sink).map((p) => p.id)).toEqual([me.id]);
    session.receive(req(big.id, frac.id));
    expect(profiles(sink)).toHaveLength(1);
    expect(session.state).toBe('active');
    for (const row of [big, frac]) {
      expect(fx.logs.filter((l) => l.includes(`character ${row.id} `))).toHaveLength(1);
    }
  });

  it('an accepted edit whose new revision cannot be encoded is saved, logged once and never thrown', () => {
    const a = fx.character(1, 'Ann', 150, 300);
    const b = fx.character(2, 'Bob', 153, 300);
    sql(`UPDATE characters SET revision = ${VARINT_MAX} WHERE id = ${a.id}`);
    const editor = fx.join(1, a.id);
    const viewer = fx.join(2, b.id);
    editor.sink.clear();
    viewer.sink.clear();
    expect(() => editor.session.receive(frame({ type: 'RENAME', name: 'Anne' }))).not.toThrow();
    expect(fx.store.getCharacter(a.id)).toMatchObject({ name: 'Anne', revision: VARINT_MAX + 1 });
    expect(profiles(editor.sink)).toEqual([]);
    expect(profiles(viewer.sink)).toEqual([]);
    expect(fx.logs.filter((l) => l.includes(`character ${a.id} `))).not.toHaveLength(0);
    editor.session.receive(frame({ type: 'PING', t: 5 }));
    expect(editor.sink.last('PONG').t).toBe(5);
    expectQuiet(fx.room);
  });
});
