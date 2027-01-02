import {
  cellIndex,
  Motion,
  quantise,
  type ServerMessage,
  type Sleeper,
} from '@stansworld/protocol';
import { describe, expect, it } from 'vitest';
import { AWAKE_DRAW_RANGE_M, DRAWN_SLEEPERS } from '../net/constants';
import { WorldView } from '../net/worldView';
import type { CharacterFrame, CharacterLayer, CharacterProfile } from './characters';
import { MAX_MARKERS } from './constants';
import {
  planCrowd,
  planFrame,
  type CrowdInput,
  type CrowdRemote,
  type CrowdSleeper,
} from './crowd';

function sleeper(id: number, mx: number, mz: number): CrowdSleeper {
  return { id, mx, mz, x: Math.round(mx * 64), z: Math.round(mz * 64), heading: 0, revision: 1 };
}

const remote = (id: number, x: number, z: number): CrowdRemote => ({
  id,
  pose: { x, z, heading: 0 },
});

// What the scene receives from the net layer: the ids of WorldView.wantedProfiles, in its order.
function wantedOf(view: WorldView, x: number, z: number): number[] {
  return view.wantedProfiles(x, z, AWAKE_DRAW_RANGE_M).map((w) => w.id);
}

const enter = (slot: number, id: number, mx: number, mz: number): ServerMessage => ({
  type: 'ENTER',
  slot,
  id,
  x: quantise(mx),
  z: quantise(mz),
  heading: 0,
  state: Motion.idle,
  revision: 1,
});
const wireSleeper = (id: number, mx: number, mz: number): Sleeper => ({
  id,
  x: quantise(mx),
  z: quantise(mz),
  heading: 0,
  revision: 1,
});
const cellOf = (s: Sleeper): ServerMessage => ({
  type: 'CELL',
  cell: cellIndex(s.x, s.z),
  overflow: 0,
  sleepers: [s],
});

const plan = (
  sleepers: CrowdSleeper[],
  wanted: readonly number[],
  extra: Partial<CrowdInput> = {},
) =>
  planCrowd({
    sleepers,
    overflow: new Map(),
    wanted,
    remotes: [],
    x: 500,
    z: 500,
    ...extra,
  });

describe('crowd planner', () => {
  it('draws nobody and marks nothing for an empty world', () => {
    expect(plan([], [])).toEqual({ awake: [], drawn: [], markers: [] });
  });

  it('draws one wanted sleeper and marks nothing', () => {
    const p = plan([sleeper(1, 510, 510)], [1]);
    expect(p.drawn.map((s) => s.id)).toEqual([1]);
    expect(p.markers).toEqual([]);
  });

  it('draws exactly the wanted ids in the order they are wanted, whatever the order of its input', () => {
    const all = [sleeper(1, 510, 510), sleeper(2, 520, 520), sleeper(3, 530, 530)];
    const p = plan(all, [3, 1]);
    expect(p.drawn.map((s) => s.id)).toEqual([3, 1]);
    expect(p.markers.reduce((n, m) => n + m.count, 0)).toBe(1);
  });

  it('does not draw a sleeper nobody wants, however near it is', () => {
    const p = plan([sleeper(1, 500.5, 500), sleeper(2, 900, 900)], [2]);
    expect(p.drawn.map((s) => s.id)).toEqual([2]);
    expect(p.markers.map((m) => m.count)).toEqual([1]);
  });

  it('draws the 40 wanted of 1,200 and keeps the rest as counts, none lost', () => {
    const view = new WorldView();
    const cells = new Map<number, Sleeper[]>();
    for (let i = 0; i < 1200; i++) {
      const wire = wireSleeper(i + 1, 20 + (i % 40) * 24, 20 + Math.floor(i / 40) * 30);
      const cell = cellIndex(wire.x, wire.z);
      cells.set(cell, [...(cells.get(cell) ?? []), wire]);
    }
    for (const [cell, list] of cells) {
      view.apply({ type: 'CELL', cell, overflow: 0, sleepers: list }, 0);
    }
    const sleepers = view.sleepers();
    const p = plan(sleepers, wantedOf(view, 500, 500));
    expect(p.drawn).toHaveLength(DRAWN_SLEEPERS);
    const drawnIds = new Set(p.drawn.map((s) => s.id));
    expect(drawnIds.size).toBe(40);
    const worstDrawn = Math.max(...p.drawn.map((s) => Math.hypot(s.mx - 500, s.mz - 500)));
    for (const s of sleepers) {
      if (!drawnIds.has(s.id)) {
        expect(Math.hypot(s.mx - 500, s.mz - 500)).toBeGreaterThanOrEqual(worstDrawn);
      }
    }
    expect(p.markers.length).toBeLessThanOrEqual(MAX_MARKERS);
    for (const m of p.markers) {
      const undrawn = sleepers.filter((s) => !drawnIds.has(s.id) && cellIndex(s.x, s.z) === m.cell);
      expect(m.count).toBe(undrawn.length);
    }
  });

  it('keeps every undrawn sleeper in some marker when the cells are few', () => {
    const sleepers: CrowdSleeper[] = [];
    for (let i = 0; i < 100; i++)
      sleepers.push(sleeper(i + 1, 10 + (i % 10) * 5, 10 + Math.floor(i / 10) * 5));
    const wanted = sleepers.slice(0, 40).map((s) => s.id);
    const p = plan(sleepers, wanted, { x: 30, z: 30 });
    expect(p.drawn).toHaveLength(40);
    expect(p.markers.reduce((n, m) => n + m.count, 0)).toBe(60);
  });

  it('adds the server overflow to a cell, and marks a cell of overflow alone at its centre', () => {
    const cell = cellIndex(Math.round(100 * 64), Math.round(100 * 64));
    const p = plan([sleeper(1, 100, 100), sleeper(2, 101, 101)], [1], {
      overflow: new Map([
        [cell, 7],
        [5, 3],
      ]),
      x: 100,
      z: 100,
    });
    expect(p.markers.find((m) => m.cell === cell)?.count).toBe(8);
    const lone = p.markers.find((m) => m.cell === 5);
    expect(lone).toMatchObject({ count: 3, x: 5 * 64 + 32, z: 32 });
  });

  it('places a marker at the centroid of its undrawn sleepers', () => {
    const p = plan([sleeper(1, 10, 10), sleeper(2, 20, 30), sleeper(3, 30, 20)], [1], {
      x: 10,
      z: 10,
    });
    expect(p.markers).toHaveLength(1);
    expect(p.markers[0].x).toBeCloseTo(25, 6);
    expect(p.markers[0].z).toBeCloseTo(25, 6);
  });

  it('leaves the own id out of the bodies and the markers, orders markers nearest first, and caps them', () => {
    const sleepers = [sleeper(9, 500, 500)];
    for (let c = 0; c < 30; c++)
      sleepers.push(sleeper(100 + c, (c % 16) * 64 + 5, Math.floor(c / 16) * 64 + 5));
    const p = plan(sleepers, [], { ownId: 9, x: 0, z: 0 });
    expect(p.drawn).toEqual([]);
    expect(p.markers).toHaveLength(MAX_MARKERS);
    const d = p.markers.map((m) => Math.hypot(m.x, m.z));
    expect([...d].sort((a, b) => a - b)).toEqual(d);
    expect(p.markers.some((m) => m.count === 1 && m.x === 500)).toBe(false);
  });

  it('never draws the own sleeper as a second body, even when it is wanted', () => {
    const p = plan([sleeper(9, 500, 500), sleeper(2, 510, 510)], [9, 2], { ownId: 9 });
    expect(p.drawn.map((s) => s.id)).toEqual([2]);
    expect(p.markers).toEqual([]);
  });

  it('breaks a tie between two markers by the cell, whatever order the sleepers arrive in', () => {
    // Cells 0 and 1 (x 0 to 64 and 64 to 128), both 32 m from x = 42 on the same row.
    const west = sleeper(1, 10, 10);
    const east = sleeper(2, 74, 10);
    expect(cellIndex(west.x, west.z)).toBe(0);
    expect(cellIndex(east.x, east.z)).toBe(1);
    const p = plan([east, west], [], { x: 42, z: 10, maxMarkers: 1 });
    expect(p.markers.map((m) => m.cell)).toEqual([0]);
  });
});

describe('the awake bodies are the wanted ones', () => {
  const OWN = { x: 100, z: 100 };
  const viewWith = (lastX: number): WorldView => {
    const view = new WorldView();
    view.apply(enter(1, 7, lastX, OWN.z), 1000);
    return view;
  };

  it('draws a remote whose last snapshot is in range although its drawn pose is just out', () => {
    // last reported 191.9 m away, drawn 192.1 m away
    const view = viewWith(OWN.x + 191.9);
    const wanted = wantedOf(view, OWN.x, OWN.z);
    expect(wanted).toEqual([7]);
    const p = plan([], wanted, { remotes: [remote(7, OWN.x + 192.1, OWN.z)], ...OWN });
    expect(p.awake.map((r) => r.id)).toEqual([7]);
    expect(p.awake[0].pose.x).toBeCloseTo(OWN.x + 192.1, 9);
  });

  it('leaves out a remote whose last snapshot is out of range although its drawn pose is in', () => {
    // last reported 192.5 m away, drawn 191.5 m away: no profile is requested for it, so no body
    const view = viewWith(OWN.x + 192.5);
    const wanted = wantedOf(view, OWN.x, OWN.z);
    expect(wanted).toEqual([]);
    const p = plan([], wanted, { remotes: [remote(7, OWN.x + 191.5, OWN.z)], ...OWN });
    expect(p.awake).toEqual([]);
  });

  it('draws a remote and a sleeper of one id once', () => {
    const p = plan([sleeper(7, 105, 100)], [7], { remotes: [remote(7, 104, 100)], ...OWN });
    expect(p.awake.map((r) => r.id)).toEqual([7]);
    expect(p.drawn).toEqual([]);
    expect(p.markers).toEqual([]);
  });

  it('does not count a remote that is not wanted into a marker through its sleeper record', () => {
    const p = plan([sleeper(7, 105, 100)], [], { remotes: [remote(7, 104, 100)], ...OWN });
    expect(p.awake).toEqual([]);
    expect(p.drawn).toEqual([]);
    expect(p.markers).toEqual([]);
  });

  it('puts the awake bodies in the order they are wanted', () => {
    const p = plan([], [5, 3, 9], {
      remotes: [remote(9, 1, 1), remote(3, 2, 2), remote(5, 3, 3), remote(4, 4, 4)],
    });
    expect(p.awake.map((r) => r.id)).toEqual([5, 3, 9]);
  });
});

describe('the drawn set and WorldView.wantedProfiles are one set', () => {
  // A small seeded generator, so a failure reproduces.
  function rng(seed: number): () => number {
    let s = seed;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  it.each([1, 2, 3, 4, 5, 6])(
    'agrees on a seeded random world (seed %i), ties included',
    (seed) => {
      const next = rng(seed);
      const view = new WorldView();
      const own = { x: 300 + next() * 100, z: 300 + next() * 100 };
      let id = 1;
      // sleepers on a 5 m grid around the own position, so many are the same distance away
      for (let i = 0; i < 90; i++) {
        const mx = own.x + (Math.floor(next() * 9) - 4) * 5;
        const mz = own.z + (Math.floor(next() * 9) - 4) * 5;
        view.apply(cellOf(wireSleeper(id++, mx, mz)), 0);
      }
      const remotes: CrowdRemote[] = [];
      for (let i = 0; i < 12; i++) {
        // awake players around the edge of the range, drawn a little either side of their last report
        const angle = next() * 2 * Math.PI;
        const d = AWAKE_DRAW_RANGE_M + (next() - 0.5) * 3;
        const mx = own.x + Math.cos(angle) * d;
        const mz = own.z + Math.sin(angle) * d;
        view.apply(enter(i, id, mx, mz), 1000);
        remotes.push(remote(id, mx + (next() - 0.5), mz + (next() - 0.5)));
        id++;
      }
      const wanted = wantedOf(view, own.x, own.z);
      const p = planCrowd({
        sleepers: view.sleepers(),
        overflow: new Map(),
        wanted,
        remotes,
        x: own.x,
        z: own.z,
      });
      const drawnIds = [...p.awake.map((r) => r.id), ...p.drawn.map((s) => s.id)];
      expect(drawnIds).toEqual(wanted);
      expect(p.drawn.length).toBeLessThanOrEqual(DRAWN_SLEEPERS);
    },
  );
});

function spyLayer(): CharacterLayer & { frames: CharacterFrame[] } {
  const frames: CharacterFrame[] = [];
  return {
    frames,
    object: undefined as never,
    update: (frame) => void frames.push(frame),
    dispose: () => undefined,
  };
}

describe('the frame the character layer receives', () => {
  const ada: CharacterProfile = {
    id: 2,
    revision: 3,
    name: 'Ada',
    appearance: new Uint8Array([1, 2]),
  };
  const input = {
    own: { x: 100, z: 100, heading: 64, lying: false },
    ownId: 1 as number | undefined,
    wanted: [2, 3],
    remotes: [remote(2, 103, 100)],
    sleepers: [sleeper(3, 104, 104)],
    overflow: new Map<number, number>(),
    profile: (id: number) => (id === 2 ? ada : undefined),
    groundAt: () => 2,
  };

  it('carries the profile lookup into update(), answering for a drawn id', () => {
    const layer = spyLayer();
    layer.update(planFrame(input).frame);
    const [frame] = layer.frames;
    expect(frame.profile(2)).toBe(ada);
    expect(frame.profile(3)).toBeUndefined();
    expect(frame.profile(2)?.appearance).toEqual(new Uint8Array([1, 2]));
  });

  it('lists the own body first, then the awake ones, then the lying ones, with the ground function', () => {
    const { frame, bodies } = planFrame(input);
    expect(frame.bodies).toEqual(bodies);
    expect(bodies.map((b) => [b.id, b.lying])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
    expect(bodies[0]).toMatchObject({ x: 100, z: 100, heading: 64 });
    expect(bodies[1]).toMatchObject({ x: 103, z: 100 });
    expect(bodies[2]).toMatchObject({ x: 104, z: 104 });
    expect(frame.groundAt(0, 0)).toBe(2);
  });

  it('has no own body while the own id is not known', () => {
    const { bodies } = planFrame({ ...input, ownId: undefined });
    expect(bodies.map((b) => b.id)).toEqual([2, 3]);
  });

  it('draws the own id once even when it is a listed and wanted sleeper', () => {
    const { bodies } = planFrame({
      ...input,
      wanted: [1, 2, 3],
      sleepers: [sleeper(1, 100, 100), sleeper(3, 104, 104)],
    });
    expect(bodies.filter((b) => b.id === 1)).toHaveLength(1);
    expect(bodies.map((b) => b.id)).toEqual([1, 2, 3]);
  });

  it('lists the markers nearest the own position first', () => {
    const { plan } = planFrame({
      ...input,
      wanted: [],
      remotes: [],
      sleepers: [sleeper(11, 10, 100), sleeper(12, 130, 100)],
    });
    expect(plan.markers.map((m) => Math.round(m.x))).toEqual([130, 10]);
  });

  it('draws an awake body at the heading of its remote pose', () => {
    const { bodies } = planFrame({
      ...input,
      remotes: [{ id: 2, pose: { x: 103, z: 100, heading: 64 } }],
    });
    expect(bodies.find((b) => b.id === 2)?.heading).toBe(64);
  });
});
