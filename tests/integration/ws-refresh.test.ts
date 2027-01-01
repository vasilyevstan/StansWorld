import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForgetReason, type ServerMessage } from '@stansworld/protocol';
import { lookCode } from './harness';
import { startWs, type WsClient, type WsFixture } from './ws-harness';

let fx: WsFixture;
beforeEach(async () => {
  fx = await startWs();
});
afterEach(async () => {
  await fx.stop();
});

type Of<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;
const all = <T extends ServerMessage['type']>(c: WsClient, type: T) =>
  c.messages.filter((m) => m.type === type) as Of<T>[];

// A viewer awake at the landing capsule, with whatever sleepers are already there listed.
async function viewer() {
  const v = await fx.player('Viewer');
  const c = await fx.connect(v.client);
  c.send({ type: 'HELLO', version: 1, characterId: v.ids[0] });
  await fx.until(() => all(c, 'WELCOME').length === 1, 'WELCOME');
  await fx.until(() => all(c, 'CELL').length > 0, 'the first CELL');
  return c;
}
const listed = (c: WsClient): number[] =>
  all(c, 'CELL').flatMap((m) => m.sleepers.map((s) => s.id));

describe('the HTTP API tells the room about every character write', () => {
  it('a created character appears in the next CELL a viewer in range receives', async () => {
    const c = await viewer();
    const owner = await fx.player();
    const res = await owner.client.send('POST', '/api/characters', {
      body: { name: 'Newcomer', appearance: lookCode(3) },
    });
    expect(res.status).toBe(201);
    fx.clock.advance(10_000); // a changed cell is resent at most once per 10 s
    await fx.until(() => listed(c).includes(res.json.id), 'the new sleeper in a CELL');
  });

  it('a rename and a new look reach a viewer that lists the sleeper, as a new revision in its CELL', async () => {
    const owner = await fx.player('Sleeper');
    const c = await viewer();
    const id = owner.ids[0];
    const revisionSeen = () =>
      Math.max(
        0,
        ...all(c, 'CELL').flatMap((m) =>
          m.sleepers.filter((s) => s.id === id).map((s) => s.revision),
        ),
      );
    const first = revisionSeen();
    expect(first).toBeGreaterThan(0);

    const renamed = await owner.client.send('PATCH', `/api/characters/${id}`, {
      body: { name: 'Renamed' },
    });
    expect(renamed.status).toBe(200);
    fx.clock.advance(10_000);
    await fx.until(() => revisionSeen() === renamed.json.revision, 'the renamed revision');

    fx.clock.advance(10_000);
    const relooked = await owner.client.send('PATCH', `/api/characters/${id}`, {
      body: { appearance: lookCode(9) },
    });
    expect(relooked.status).toBe(200);
    fx.clock.advance(10_000);
    await fx.until(() => revisionSeen() === relooked.json.revision, 'the re-looked revision');
    expect(relooked.json.revision).toBeGreaterThan(renamed.json.revision);
  });

  it('a rename and a new look are pushed as PROFILE to a viewer that lists the sleeper, without a PROFILE_REQ', async () => {
    const owner = await fx.player('Sleeper');
    const c = await viewer();
    const id = owner.ids[0];
    expect(listed(c)).toContain(id);
    expect(all(c, 'PROFILE')).toEqual([]);

    const renamed = await owner.client.send('PATCH', `/api/characters/${id}`, {
      body: { name: 'Renamed' },
    });
    expect(renamed.status).toBe(200);
    await fx.until(() => all(c, 'PROFILE').length === 1, 'the pushed PROFILE');
    expect(all(c, 'PROFILE')[0]).toMatchObject({
      id,
      name: 'Renamed',
      revision: renamed.json.revision,
    });

    fx.clock.advance(10_000); // one rename per 10 s
    const relooked = await owner.client.send('PATCH', `/api/characters/${id}`, {
      body: { appearance: lookCode(9) },
    });
    expect(relooked.status).toBe(200);
    await fx.until(() => all(c, 'PROFILE').length === 2, 'the second pushed PROFILE');
    const second = all(c, 'PROFILE')[1];
    expect(second).toMatchObject({ id, name: 'Renamed', revision: relooked.json.revision });
    expect(second.revision).toBeGreaterThan(renamed.json.revision);
    expect([...second.appearance]).toEqual([...Buffer.from(lookCode(9), 'base64url')]);

    for (let i = 0; i < 3; i++) fx.tick();
    // A PING and its PONG share the TCP stream with every earlier frame: once the PONG is here,
    // no further PROFILE can still be on its way.
    const pongs = () => all(c, 'PONG').length;
    const before = pongs();
    c.send({ type: 'PING', t: 7 });
    await fx.until(() => pongs() > before, 'the PONG');
    expect(all(c, 'PROFILE')).toHaveLength(2);
  });

  it('a viewer that asks after the new revision shows in a CELL gets PROFILE with the new name (the request path, not the push)', async () => {
    const owner = await fx.player('Sleeper');
    const c = await viewer();
    const id = owner.ids[0];
    c.send({ type: 'PROFILE_REQ', ids: [id] });
    await fx.until(() => all(c, 'PROFILE').length === 1, 'the first PROFILE');
    expect(all(c, 'PROFILE')[0]).toMatchObject({ id, name: 'Sleeper' });

    const renamed = await owner.client.send('PATCH', `/api/characters/${id}`, {
      body: { name: 'Renamed' },
    });
    expect(renamed.status).toBe(200);
    fx.clock.advance(10_000);
    await fx.until(
      () =>
        all(c, 'CELL').some((m) => m.sleepers.some((s) => s.revision === renamed.json.revision)),
      'the renamed revision in a CELL',
    );
    fx.clock.advance(1_000); // the PROFILE_REQ bucket refills
    c.send({ type: 'PROFILE_REQ', ids: [id] });
    await fx.until(() => all(c, 'PROFILE').length === 2, 'the second PROFILE');
    expect(all(c, 'PROFILE')[1]).toMatchObject({
      id,
      name: 'Renamed',
      revision: renamed.json.revision,
    });
  });

  it('a deleted character is forgotten by the viewers that list it', async () => {
    const owner = await fx.player('Doomed');
    const c = await viewer();
    const id = owner.ids[0];
    expect(listed(c)).toContain(id);
    const deleted = await owner.client.send('DELETE', `/api/characters/${id}`);
    expect(deleted.status).toBe(204);
    await fx.until(
      () => all(c, 'FORGET').some((f) => f.id === id && f.reason === ForgetReason.deleted),
      'FORGET(deleted)',
    );
  });

  it('a refused write does not disturb the viewer', async () => {
    const owner = await fx.player('Stays');
    const c = await viewer();
    const id = owner.ids[0];
    const before = c.messages.length;
    const refused = await owner.client.send('PATCH', `/api/characters/${id}`, {
      body: { appearance: 'AAAA' },
    });
    expect(refused.status).toBe(422);
    fx.clock.advance(10_000);
    for (let i = 0; i < 3; i++) fx.tick();
    await fx.until(() => true);
    expect(c.messages.slice(before)).toEqual([]);
  });
});
