import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { quantise } from '@stansworld/protocol';
import { cellOf } from '../../apps/server/src/room/aoi';
import { bandFailures, healthFailures, type Band, type Bot } from '../../tools/bots';
import { TestClock } from '../../apps/server/src/clock';
import { hashToken, IDENTITY_COOKIE, issueToken } from '../../apps/server/src/identity';
import { INACTIVE_TTL_MS } from '../../apps/server/src/expiry';
import { hello, lookBytes, playerBytes } from '../../apps/server/src/room/kit';
import { RecordingSink } from '../../apps/server/src/room/kit';
import { openStore } from '../../apps/server/src/store';
import { makeTempDir } from '../../apps/server/src/testing';
import { Sim, type Seeded } from './bot-sim';

// Plan section 6, the join and the border crossings, measured at the WebSocket: a real bot on a
// real socket, the worst id widths (4-byte ids and revisions, 32-byte names). The server sends one
// frame per client per tick, so the records of a join share frames and pay fewer 2- and 4-byte
// headers than the room-level fixture (apps/server/src/room/size-gates.test.ts: 9,223, 20,923 and
// 3,144 B, one frame per record). Both figures are pinned; the band is the plan's.

const JOIN_300: Band = { calculated: 9592, budget: 10_000 };
const JOIN_1200: Band = { calculated: 21_292, budget: 22_000 };
const CROSSINGS: Band = { calculated: 3175, budget: 3175 };

const FIRST_4_BYTE_ID = 2 ** 21;
const NAME = (n: number): string => `Character-${String(n).padStart(4, '0')}`.padEnd(32, 'x');
const CENTRE = 8 * 64 + 32;

// What the bot measured over the real socket, framing included. They equal the room-level totals of
// apps/server/src/room/size-gates.test.ts (9,223 and 20,923 B for the joins, 3,144 B for the
// crossings): the room already batches a frame per flush and the net layer sends each of those
// frames as one WebSocket frame, so tick framing adds and saves no header. The plan's bands hold.
export const MEASURED_WS = { join300: 9223, join1200: 20_923, crossings: 3144 };

let sim: Sim | undefined;
let sinks: RecordingSink[] = [];
afterEach(async () => {
  await sim?.stop();
  sim = undefined;
  sinks = [];
});

function prepare(perCell: number, me: { x: number; z: number }, crowd: number, cxTo = 10) {
  const tmp = makeTempDir('bots-join-');
  const dbPath = tmp.file('stansworld.sqlite');
  const store = openStore(dbPath, {
    clock: new TestClock(),
    ttlMs: INACTIVE_TTL_MS,
    log: () => {},
  });
  const token = issueToken();
  try {
    store.createPlayer(playerBytes(250));
    store.createCharacter({
      playerId: playerBytes(250),
      name: 'Seed',
      appearance: lookBytes(0),
      spawn: () => ({ x: 1, z: 1, heading: 0 }),
    });
  } finally {
    store.close();
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`DELETE FROM characters`);
  db.exec(`UPDATE sqlite_sequence SET seq = ${FIRST_4_BYTE_ID - 1} WHERE name = 'characters'`);
  db.close();
  const again = openStore(dbPath, {
    clock: new TestClock(),
    ttlMs: INACTIVE_TTL_MS,
    log: () => {},
  });
  const awake: number[] = [];
  try {
    let n = 0;
    for (let cx = 6; cx <= cxTo; cx++) {
      for (let cz = 6; cz <= 10; cz++) {
        for (let i = 0; i < perCell; i++) {
          const owner = playerBytes(100 + (n % 100));
          if (!again.getPlayer(owner)) again.createPlayer(owner);
          again.createCharacter({
            playerId: owner,
            name: NAME(n++),
            appearance: lookBytes(n),
            spawn: () => ({
              x: cx * 64 + 1 + (i % 8) * 7,
              z: cz * 64 + 1 + Math.floor(i / 8) * 9,
              heading: 0,
            }),
          });
        }
      }
    }
    for (let i = 0; i < crowd; i++) {
      const owner = playerBytes(1 + i);
      again.createPlayer(owner);
      awake.push(
        again.createCharacter({
          playerId: owner,
          name: NAME(5000 + i),
          appearance: lookBytes(i),
          spawn: () => ({ x: CENTRE + (i % 6) - 3, z: CENTRE + Math.floor(i / 6) - 2, heading: 0 }),
        }).id,
      );
    }
    const hash = hashToken(token)!;
    again.createPlayer(hash);
    const mine = again.createCharacter({
      playerId: hash,
      name: NAME(9999),
      appearance: lookBytes(7),
      spawn: () => ({ x: me.x, z: me.z, heading: 0 }),
    });
    const seeded: Seeded = {
      tmp,
      dbPath,
      bots: [{ id: mine.id, cookie: `${IDENTITY_COOKIE}=${token}` }],
    };
    return { seeded, awake };
  } finally {
    again.close();
    const wide = new DatabaseSync(dbPath);
    wide.exec(`UPDATE characters SET revision = ${FIRST_4_BYTE_ID} + (id % 1000)`);
    wide.close();
  }
}

async function join(
  perCell: number,
  options: {
    profiles?: boolean;
    at?: { x: number; z: number };
    crowd?: number;
    cxTo?: number;
  } = {},
): Promise<Bot> {
  const { seeded, awake } = prepare(
    perCell,
    options.at ?? { x: CENTRE, z: CENTRE },
    options.crowd ?? 31,
    options.cxTo,
  );
  sim = await Sim.startOn(seeded, {
    bots: 1,
    maxAwake: 32,
    bot: () => ({ profiles: options.profiles ?? true }),
  });
  awake.forEach((id, i) => {
    const sink = new RecordingSink();
    sinks.push(sink);
    sim!.fx.app.room.connect(playerBytes(1 + i), sink).receive(hello(id));
  });
  await sim.connectAll();
  await sim.joinAll();
  if (options.profiles === false) await sim.run(2000);
  else await sim.runUntil(() => sim!.bots[0].profilesSettled(), 'every profile', 30_000);
  await sim.run(1000);
  return sim.bots[0];
}

const all = (bot: Bot) => bot.meter.tally(0, Number.MAX_SAFE_INTEGER);
const total = (bot: Bot): number => all(bot).down.bytes;

describe('join at the WebSocket: 300 sleepers in range, 31 players, 71 profiles', () => {
  it('is within the plan band, records counted, and equals the room-level total', async () => {
    const bot = await join(12);
    const t = all(bot);
    expect(healthFailures(bot)).toEqual([]);
    expect(t.down.byType).toMatchObject({ WELCOME: 1, CELL: 25, ENTER: 31, PROFILE: 71 });
    expect(bandFailures('join', total(bot), JOIN_300)).toEqual([]);
    expect(total(bot)).toBe(MEASURED_WS.join300);
  });

  it('NEGATIVE: a bot that never asks for a profile fails the band', async () => {
    const bot = await join(12, { profiles: false });
    expect(all(bot).down.byType.PROFILE ?? 0).toBe(0);
    expect(bandFailures('join', total(bot), JOIN_300)).not.toEqual([]);
  });
});

describe('join at the WebSocket with the K cap in all 25 cells', () => {
  it('is within the plan band and equals the room-level total', async () => {
    const bot = await join(49);
    const cells = all(bot).down.byType;
    expect(cells).toMatchObject({ CELL: 25, PROFILE: 71 });
    expect(bandFailures('join', total(bot), JOIN_1200)).toEqual([]);
    expect(total(bot)).toBe(MEASURED_WS.join1200);
  });
});

describe('20 alternating crossings of one interior cell border at the WebSocket', () => {
  it('costs the 5 new CELLs once: at most 3,175 B', async () => {
    const bot = await join(48, {
      profiles: false,
      at: { x: 575.9, z: CENTRE },
      crowd: 0,
      cxTo: 11,
    });
    const from = sim!.now;
    const before = total(bot);
    const mover = sim!.fx.app.room.awakeById.get(bot.characterId)!;
    const columns: number[] = [];
    for (let i = 0; i < 20; i++) {
      const target = i % 2 === 0 ? 576.1 : 575.9;
      bot.moveTo(target, CENTRE, 0);
      await sim!.run(200);
      const { x, z } = mover.validator.authority;
      expect(x).toBe(quantise(target));
      columns.push(cellOf(x, z) & 15);
    }
    // Twenty accepted transitions across the border, not one: the byte total is only a ceiling.
    expect(columns).toEqual(Array.from({ length: 20 }, (_, i) => 9 - (i % 2)));
    await sim!.run(1000);
    const t = bot.meter.tally(from, from + 21_000);
    expect(bot.corrects).toEqual([]);
    expect(t.down.byType).toEqual({ CELL: 5 });
    expect(total(bot) - before).toBe(3144);
    expect(CROSSINGS).toEqual({ calculated: 3175, budget: 3175 });
    expect(total(bot) - before).toBe(MEASURED_WS.crossings);
    expect(bandFailures('crossings', total(bot) - before, CROSSINGS)).toEqual([]);
  });
});
