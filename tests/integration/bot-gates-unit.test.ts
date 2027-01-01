import { describe, expect, it } from 'vitest';
import type { ServerMessage } from '@stansworld/protocol';
import {
  BANDS,
  Bot,
  Meter,
  bandFailures,
  healthFailures,
  idleFailures,
  moverFailures,
  movingUpFailures,
  sleeperFailures,
  judgeAttempts,
  tickTimeFailures,
  type Attempt,
  type Band,
} from '../../tools/bots';

// The gates are pure functions: each bound is pinned at the byte or the record, on a band where it
// is the one that binds, so a gate that is loosened, one-sided or miscounting fails here.

describe('bandFailures is two-sided', () => {
  const band: Band = { calculated: 1000, budget: 5000 };
  it('within 15 % passes at both edges and fails one step outside', () => {
    expect(bandFailures('x', 1150, band)).toEqual([]);
    expect(bandFailures('x', 850, band)).toEqual([]);
    expect(bandFailures('x', 1150.01, band)).toEqual([expect.stringContaining('+ 15 %')]);
    expect(bandFailures('x', 849.99, band)).toEqual([expect.stringContaining('- 15 %')]);
  });
  it('the budget binds on its own', () => {
    const tight: Band = { calculated: 5000, budget: 5000 };
    expect(bandFailures('x', 5000, tight)).toEqual([]);
    expect(bandFailures('x', 5001, tight)).toEqual([expect.stringContaining('over the budget')]);
  });
  it('a missing measurement (NaN) fails', () => {
    expect(bandFailures('x', Number.NaN, band)).not.toEqual([]);
  });
  it('the plan figures are the literals of section 6', () => {
    expect(BANDS).toEqual({
      idleUp: { calculated: 0.53, budget: 1 },
      idleDown: { calculated: 0.22, budget: 0.5 },
      movingUp: { calculated: 130, budget: 200 },
      movers20: { calculated: 1470, budget: 2000 },
      movers31: { calculated: 2240, budget: 3000 },
      swarm100: { calculated: 7000, budget: 9000 },
    });
  });
});

const T0 = 1_000_000;

function idleMeter(
  opts: { heartbeats?: number[]; pings?: number[]; pongs?: number[] } = {},
): Meter {
  const m = new Meter();
  for (const s of opts.heartbeats ?? [20, 40, 60, 80, 100]) m.up(T0 + s * 1000, 7, 'HEARTBEAT');
  for (const s of opts.pings ?? [60]) m.up(T0 + s * 1000, 11, 'PING');
  for (const s of opts.pongs ?? [60]) {
    m.down({ t: T0 + s * 1000, bytes: 13, types: ['PONG'], movers: [], ticks: [] });
  }
  return m;
}

describe('idleFailures', () => {
  it('the exact idle cadence passes', () => {
    expect(idleFailures(idleMeter(), T0)).toEqual([]);
  });
  it('a missing, extra or late message fails', () => {
    expect(idleFailures(idleMeter({ heartbeats: [20, 40, 60, 80] }), T0).join()).toContain(
      'HEARTBEAT up: 4',
    );
    expect(
      idleFailures(idleMeter({ heartbeats: [20, 40, 60, 80, 100, 105] }), T0).join(),
    ).toContain('HEARTBEAT up: 6');
    expect(idleFailures(idleMeter({ pings: [] }), T0).join()).toContain('PING up: 0');
    expect(idleFailures(idleMeter({ pongs: [] }), T0).join()).toContain('PONG down: 0');
    expect(idleFailures(idleMeter({ pongs: [60, 61] }), T0).join()).toContain('PONG down: 2');
  });
  it('the window is [0, 110 s): a heartbeat at 110 s is outside, at 109.9 s inside', () => {
    expect(idleFailures(idleMeter({ heartbeats: [20, 40, 60, 80, 110] }), T0).join()).toContain(
      'HEARTBEAT up: 4',
    );
    const late = idleMeter({ heartbeats: [20, 40, 60, 80, 100] });
    late.up(T0 + 109_900, 7, 'HEARTBEAT');
    expect(idleFailures(late, T0).join()).toContain('HEARTBEAT up: 6');
  });
  it('any other message type is a failure', () => {
    const m = idleMeter();
    m.up(T0 + 30_000, 13, 'MOVE');
    m.down({ t: T0 + 30_000, bytes: 20, types: ['UPDATE'], movers: [], ticks: [] });
    const failures = idleFailures(m, T0).join();
    expect(failures).toContain('unexpected MOVE up');
    expect(failures).toContain('unexpected UPDATE down');
  });
  it('only a frame of nothing but PONG counts as the keep-alive answer', () => {
    const m = new Meter();
    m.down({ t: T0, bytes: 13, types: ['PONG'], movers: [], ticks: [] });
    m.down({ t: T0 + 1, bytes: 40, types: ['PONG', 'UPDATE'], movers: [3], ticks: [1] });
    const w = m.tally(T0, T0 + 1000);
    expect(w.down.bytes).toBe(53);
    expect(w.down.keepAliveBytes).toBe(13);
    expect(sleeperFailures(w, 3)).toEqual(['40 B beyond the keep-alive']);
  });
  it('the steady rates are 0.533 up and 0.217 down, the bytes of the wire', () => {
    const m = idleMeter();
    m.up(T0 + 90_000, 7, 'HEARTBEAT');
    expect(idleFailures(m, T0)).not.toEqual([]);
    const fat = new Meter();
    for (const s of [20, 40, 60, 80, 100]) fat.up(T0 + s * 1000, 17, 'HEARTBEAT');
    fat.up(T0 + 60_000, 11, 'PING');
    fat.down({ t: T0 + 60_000, bytes: 13, types: ['PONG'], movers: [], ticks: [] });
    expect(idleFailures(fat, T0).join()).toContain('idle up B/s');
  });
});

function movingMeter(moves: number, bytes = 13): Meter {
  const m = new Meter();
  for (let i = 0; i < moves; i++) m.up(T0 + Math.floor((i * 10_000) / moves), bytes, 'MOVE');
  return m;
}

describe('movingUpFailures', () => {
  it('100 MOVE of 13 B in 10 s passes; 95 and 105 are the edges of the record count', () => {
    expect(movingUpFailures(movingMeter(100).tally(T0, T0 + 10_000))).toEqual([]);
    expect(movingUpFailures(movingMeter(95).tally(T0, T0 + 10_000))).toEqual([]);
    expect(movingUpFailures(movingMeter(94).tally(T0, T0 + 10_000)).join()).toContain('MOVE sent');
    expect(movingUpFailures(movingMeter(105).tally(T0, T0 + 10_000))).toEqual([]);
    expect(movingUpFailures(movingMeter(106).tally(T0, T0 + 10_000)).join()).toContain('MOVE sent');
  });
  it('a sender that sends nothing, or a 20 Hz sender, fails', () => {
    expect(movingUpFailures(movingMeter(0).tally(T0, T0 + 10_000))).not.toEqual([]);
    expect(movingUpFailures(movingMeter(200).tally(T0, T0 + 10_000))).not.toEqual([]);
  });
  it('the byte rate is checked on its own: 100 records of 20 B are 200 B/s, over calculated', () => {
    expect(movingUpFailures(movingMeter(100, 20).tally(T0, T0 + 10_000)).join()).toContain(
      'moving up B/s',
    );
  });
});

function downMeter(opts: {
  movers: number;
  records?: (slot: number) => number;
  frameBytes?: number;
  tickPerFrame?: number;
}): Meter {
  const m = new Meter();
  const frames = 100;
  m.down({ t: T0 - 100, bytes: 5, types: ['UPDATE'], movers: [], ticks: [5000] });
  for (let f = 0; f < frames; f++) {
    const slots: number[] = [];
    for (let s = 1; s <= opts.movers; s++) if (f < (opts.records?.(s) ?? frames)) slots.push(s);
    m.down({
      t: T0 + f * 100,
      bytes: opts.frameBytes ?? 3 + 7 * opts.movers + 2 + (3 + 7 * opts.movers >= 126 ? 2 : 0),
      types: ['UPDATE'],
      movers: slots,
      ticks: [5000 + (f + 1) * (opts.tickPerFrame ?? 1)],
    });
  }
  return m;
}

describe('moverFailures', () => {
  const band = BANDS.movers20;
  const win = (m: Meter) => m.tally(T0, T0 + 10_000);
  it('20 movers, 100 records each, tick +100 per 10 s: on the figure', () => {
    const m = downMeter({ movers: 20 });
    expect(win(m).down.bytes).toBe(14_700);
    expect(moverFailures(m, win(m), 20, band)).toEqual([]);
  });
  it('the records per mover are 100 +- 5, counted per mover', () => {
    const ok = downMeter({ movers: 20, records: (s) => (s === 1 ? 95 : 100) });
    expect(moverFailures(ok, win(ok), 20, band)).toEqual([]);
    const low = downMeter({ movers: 20, records: (s) => (s === 1 ? 94 : 100) });
    expect(moverFailures(low, win(low), 20, band).join()).toContain('slot 1: 94 records');
    const doubled = downMeter({ movers: 20 });
    for (let i = 0; i < 6; i++) {
      doubled.down({ t: T0 + 5 + i, bytes: 0, types: ['UPDATE'], movers: [3], ticks: [] });
    }
    const extra = doubled.tally(T0, T0 + 10_000);
    expect(moverFailures(doubled, extra, 20, band).join()).toContain('slot 3: 106 records');
  });
  it('a missing mover (an under-counting decoder) fails', () => {
    const m = downMeter({ movers: 19 });
    expect(moverFailures(m, win(m), 20, band).join()).toContain(
      '19 movers heard from, expected 20',
    );
  });
  it('the tick stamp advances 100 +- 2 per 10 s', () => {
    for (const [perFrame, ok] of [
      [1, true],
      [1.02, true],
      [0.98, true],
      [1.03, false],
      [0.97, false],
      [2, false],
    ] as const) {
      const m = downMeter({ movers: 20, tickPerFrame: perFrame });
      const failures = moverFailures(m, win(m), 20, band).filter((f) => f.startsWith('the tick'));
      expect(failures.length === 0, `${perFrame}`).toBe(ok);
    }
  });
  it('a window without any tick stamp fails', () => {
    const m = new Meter();
    expect(moverFailures(m, m.tally(T0, T0 + 10_000), 20, band).join()).toContain('no tick stamp');
  });
  it('the band binds the bytes: 20 movers at 25 B each record is over the budget', () => {
    const m = downMeter({ movers: 20, frameBytes: 1500 });
    expect(moverFailures(m, win(m), 20, band).join()).toContain('over the budget');
  });
});

describe('sleeperFailures', () => {
  it('only the keep-alive answer may arrive, and the bot must see sleepers', () => {
    const m = new Meter();
    m.down({ t: T0, bytes: 13, types: ['PONG'], movers: [], ticks: [] });
    expect(sleeperFailures(m.tally(T0, T0 + 1000), 40)).toEqual([]);
    expect(sleeperFailures(m.tally(T0, T0 + 1000), 0)).toEqual(['the bot sees no sleeper']);
    m.down({ t: T0 + 1, bytes: 1, types: ['CELL'], movers: [], ticks: [] });
    expect(sleeperFailures(m.tally(T0, T0 + 1000), 40)).toEqual(['1 B beyond the keep-alive']);
  });
});

describe('tickTimeFailures: at most 5 ms at p99', () => {
  const run = (high: number): number[] => [...Array(593).fill(1), ...Array(7).fill(high)];

  it('exactly 5.000 ms passes and 5.001 fails (kills: p99 <= 5 made < 5, or 5 made 5.001)', () => {
    expect(tickTimeFailures(run(5))).toEqual([]);
    expect(tickTimeFailures(run(5.001))).toEqual([expect.stringContaining('over 5 ms')]);
  });
});

describe('healthFailures', () => {
  const bot = (): Bot => {
    const b = new Bot({ url: 'ws://127.0.0.1:1/ws', headers: {}, characterId: 1 });
    b.welcomeCount = 1;
    return b;
  };

  it('a clean session has none', () => {
    expect(healthFailures(bot())).toEqual([]);
  });

  it('a CORRECT received fails (kills: the CORRECT check dropped)', () => {
    const b = bot();
    b.corrects.push({ x: 1, z: 1 });
    expect(healthFailures(b)).toEqual(['1 CORRECT received']);
  });

  it('UPDATE records for an unknown slot fail (kills: the unknown-slot check dropped)', () => {
    const b = bot();
    const update = {
      type: 'UPDATE',
      tick: 1,
      movers: [{ slot: 9, x: 1, z: 1, heading: 0, state: 0 }],
    };
    b.world.apply(update as unknown as ServerMessage);
    expect(healthFailures(b)).toEqual(['UPDATE records for unknown slots']);
  });
});

describe('judgeAttempts: only a timing miss earns the one rerun', () => {
  const ok = (text: string): Attempt => ({ samples: Array(600).fill(1), starved: [], text });
  const slow = (text: string): Attempt => ({ samples: Array(600).fill(6), starved: [], text });
  const starved = (text: string): Attempt => ({
    samples: Array(600).fill(1),
    starved: ['bot 3 read 10 B'],
    text,
  });
  const short = (text: string): Attempt => ({ samples: Array(599).fill(1), starved: [], text });
  const scripted = (attempts: Attempt[]) => {
    let calls = 0;
    return {
      run: async () => {
        const next = attempts[calls++];
        if (!next) throw new Error('an unexpected extra attempt');
        return next;
      },
      calls: () => calls,
    };
  };

  it('a clean first attempt passes with one attempt', async () => {
    const s = scripted([ok('A')]);
    expect(await judgeAttempts(s.run)).toMatchObject({ ok: true, attempts: 1 });
    expect(s.calls()).toBe(1);
  });

  it('a slow first attempt and a clean rerun pass, with both results recorded', async () => {
    const s = scripted([slow('FIRST'), ok('SECOND')]);
    const verdict = await judgeAttempts(s.run);
    expect(verdict).toMatchObject({ ok: true, attempts: 2 });
    expect(verdict.message).toContain('FIRST');
    expect(verdict.message).toContain('SECOND');
  });

  it('two slow attempts fail with both results in the message', async () => {
    const s = scripted([slow('FIRST'), slow('SECOND')]);
    const verdict = await judgeAttempts(s.run);
    expect(verdict).toMatchObject({ ok: false, attempts: 2 });
    expect(verdict.message).toContain('FIRST');
    expect(verdict.message).toContain('SECOND');
    expect(verdict.message).toContain('over 5 ms');
  });

  it('a slow first attempt and a starved rerun fail', async () => {
    const verdict = await judgeAttempts(scripted([slow('FIRST'), starved('SECOND')]).run);
    expect(verdict).toMatchObject({ ok: false, attempts: 2 });
    expect(verdict.message).toContain('bot 3 read 10 B');
  });

  it('a slow first attempt and a short rerun fail', async () => {
    const verdict = await judgeAttempts(scripted([slow('FIRST'), short('SECOND')]).run);
    expect(verdict).toMatchObject({ ok: false, attempts: 2 });
    expect(verdict.message).toContain('599 ticks measured, not 600');
  });

  it('a starved first attempt fails at once, with no second call', async () => {
    const s = scripted([starved('FIRST'), ok('SECOND')]);
    const verdict = await judgeAttempts(s.run);
    expect(verdict).toMatchObject({ ok: false, attempts: 1 });
    expect(s.calls()).toBe(1);
    expect(verdict.message).toContain('FIRST');
    expect(verdict.message).toContain('bot 3 read 10 B');
  });

  it('a short first attempt fails at once, with no second call', async () => {
    const s = scripted([short('FIRST'), ok('SECOND')]);
    const verdict = await judgeAttempts(s.run);
    expect(verdict).toMatchObject({ ok: false, attempts: 1 });
    expect(s.calls()).toBe(1);
    expect(verdict.message).toContain('599 ticks measured, not 600');
  });

  it('a slow and starved first attempt fails at once (starvation is not a timing miss)', async () => {
    const both: Attempt = { ...starved('FIRST'), samples: Array(600).fill(6) };
    const s = scripted([both, ok('SECOND')]);
    expect(await judgeAttempts(s.run)).toMatchObject({ ok: false, attempts: 1 });
    expect(s.calls()).toBe(1);
  });
});
