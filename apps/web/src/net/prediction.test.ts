import { describe, expect, it } from 'vitest';
import { Motion, quantise } from '@stansworld/protocol';
import {
  MOTION_SPEED_MPS,
  MoveValidator,
  Nav,
  createTestWorld,
  groundY,
  isWalkable,
  loadWorld,
  navAt,
  type World,
} from '@stansworld/world';
import { JUMP_DURATION_S, LocalPlayer, headingByte, type MoveIntent } from './prediction';

const world: World = loadWorld(createTestWorld('a'));
const go = (dirX: number, dirZ: number, run = false, jump = false): MoveIntent => ({
  dirX,
  dirZ,
  run,
  jump,
});
const idle = go(0, 0);

function run(player: LocalPlayer, seconds: number, intent: MoveIntent, dt = 1 / 60): void {
  for (let t = 0; t < seconds - 1e-9; t += dt) player.step(dt, intent);
}

describe('headingByte', () => {
  it('0 looks along +z and a full turn is 256 steps', () => {
    expect(headingByte(0, 1)).toBe(0);
    expect(headingByte(1, 0)).toBe(64);
    expect(headingByte(0, -1)).toBe(128);
    expect(headingByte(-1, 0)).toBe(192);
    expect(headingByte(-0.001, 1)).toBe(0);
    expect(headingByte(-0.1, 1)).toBe(252);
  });
});

describe('LocalPlayer', () => {
  it('walks at 2.5 m/s and runs at 5 m/s, never faster', () => {
    const p = new LocalPlayer(world);
    p.reset(100, 100, 0);
    run(p, 2, go(1, 0));
    expect(p.x).toBeCloseTo(105, 6);
    expect(p.state).toBe(Motion.walk);
    expect(p.heading).toBe(64);
    p.reset(100, 100, 0);
    run(p, 2, go(1, 0, true));
    expect(p.x).toBeCloseTo(110, 6);
    expect(p.state).toBe(Motion.run);
    p.reset(100, 100, 0);
    run(p, 1, go(3, 4, true));
    expect(Math.hypot(p.x - 100, p.z - 100)).toBeCloseTo(5, 6);
  });

  it('stands idle without input and keeps its heading', () => {
    const p = new LocalPlayer(world);
    p.reset(100, 100, 77);
    run(p, 1, idle);
    expect(p.state).toBe(Motion.idle);
    expect(p.heading).toBe(77);
    expect([p.x, p.z]).toEqual([100, 100]);
  });

  it('is stopped by the wall and slides along it', () => {
    const p = new LocalPlayer(world);
    p.reset(195, 250, 0);
    run(p, 4, go(1, 0, true));
    expect(p.x).toBeLessThan(200.01);
    expect(p.x).toBeGreaterThan(199);
    const before = p.z;
    run(p, 1, go(1, 1, true));
    expect(p.z).toBeGreaterThan(before + 2);
    expect(p.x).toBeLessThan(200.01);
  });

  it('stays inside the world and out of deep water', () => {
    const p = new LocalPlayer(world);
    p.reset(1, 1, 0);
    run(p, 3, go(-1, -1, true));
    expect(p.x).toBeGreaterThanOrEqual(0);
    expect(p.z).toBeGreaterThanOrEqual(0);
    p.reset(50, 470, 0);
    run(p, 20, go(0, 1, true));
    expect(navAt(world.nav, p.x, p.z)).not.toBe(Nav.blocked);
    expect(p.z).toBeLessThan(492);
  });

  it('wades at 1.5 m/s in shallow water', () => {
    let z = 470;
    while (navAt(world.nav, 50, z) !== Nav.wade && z < 500) z += 0.25;
    expect(navAt(world.nav, 50, z)).toBe(Nav.wade);
    const p = new LocalPlayer(world);
    p.reset(50, z, 0);
    p.step(0.01, go(1, 0, true));
    expect(p.state).toBe(Motion.wade);
    const x0 = p.x;
    run(p, 0.5, go(1, 0, true));
    expect((p.x - x0) / 0.5).toBeCloseTo(MOTION_SPEED_MPS[Motion.wade], 1);
  });

  it('jumps for about 0.6 s at the speed it had, then lands in its ground state', () => {
    const p = new LocalPlayer(world);
    p.reset(100, 100, 0);
    run(p, 1, go(0, 1, true));
    p.step(1 / 60, go(0, 1, true, true));
    expect(p.state).toBe(Motion.jump);
    const z0 = p.z;
    let t = 0;
    while (p.state === Motion.jump && t < 2) {
      p.step(1 / 60, go(0, 1, true));
      t += 1 / 60;
    }
    expect(t).toBeCloseTo(JUMP_DURATION_S, 1);
    expect((p.z - z0) / t).toBeCloseTo(5, 1);
    expect(p.state).toBe(Motion.run);
  });

  it('reports the ground height the server uses', () => {
    const p = new LocalPlayer(world);
    p.reset(100, 100, 0);
    expect(p.y).toBe(groundY(world, 100, 100));
    p.reset(300, 492, 0);
    expect(p.y).toBe(2.5);
  });

  it('ignores a step of no time', () => {
    const p = new LocalPlayer(world);
    p.reset(100, 100, 0);
    p.step(0, go(1, 0));
    p.step(-1, go(1, 0));
    expect([p.x, p.state]).toEqual([100, Motion.idle]);
  });
});

describe('LocalPlayer over a long frame', () => {
  it('a 1.5 s run at the wall stops at it instead of landing behind it', () => {
    const p = new LocalPlayer(world);
    p.reset(197.5, 250, 64);
    p.step(1.5, go(1, 0, true));
    expect(p.x).toBeGreaterThan(197.5);
    expect(p.x).toBeLessThan(200);
    expect(isWalkable(world, p.x, p.z)).toBe(true);
  });

  it('a 1.5 s frame along a wall slides along it and never enters it', () => {
    const p = new LocalPlayer(world);
    p.reset(198, 250, 64);
    p.step(1.5, go(1, -0.3, true));
    expect(p.x).toBeLessThan(200);
    expect(p.z).toBeLessThan(250);
    expect(isWalkable(world, p.x, p.z)).toBe(true);
  });

  it('a 1.5 s frame in the open covers the whole distance', () => {
    const p = new LocalPlayer(world);
    p.reset(100, 100, 0);
    p.step(1.5, go(0, 1, true));
    expect(p.z).toBeCloseTo(107.5, 9);
  });

  // The per-frame algorithm before the split, for frames of at most 0.2 s.
  function oldAdvance(
    pos: { x: number; z: number },
    dir: [number, number],
    run: boolean,
    dt: number,
  ) {
    const len = Math.hypot(dir[0], dir[1]);
    const ux = dir[0] / len;
    const uz = dir[1] / len;
    const state =
      navAt(world.nav, pos.x, pos.z) === Nav.wade ? Motion.wade : run ? Motion.run : Motion.walk;
    const dx = ux * MOTION_SPEED_MPS[state] * dt;
    const dz = uz * MOTION_SPEED_MPS[state] * dt;
    if (isWalkable(world, pos.x + dx, pos.z + dz)) {
      pos.x += dx;
      pos.z += dz;
    } else if (dx !== 0 && isWalkable(world, pos.x + dx, pos.z)) {
      pos.x += dx;
    } else if (dz !== 0 && isWalkable(world, pos.x, pos.z + dz)) {
      pos.z += dz;
    }
  }

  it.each([
    ['into the wall and along it', 190, 250, [1, 0.4], true, 60, 1 / 60],
    ['from the shore into the water', 100, 470, [0, 1], false, 20, 1 / 60],
    ['a 0.2 s frame at the wall', 195, 250, [1, 0], true, 3, 0.2],
  ] as const)('%s: one frame is exactly what it was', (_name, x, z, dir, run, seconds, dt) => {
    const p = new LocalPlayer(world);
    p.reset(x, z, 0);
    const ref = { x, z };
    for (let t = 0; t < seconds - 1e-9; t += dt) {
      p.step(dt, go(dir[0], dir[1], run));
      oldAdvance(ref, [dir[0], dir[1]], run, dt);
      expect(p.x).toBeCloseTo(ref.x, 9);
      expect(p.z).toBeCloseTo(ref.z, 9);
    }
  });
});

describe('LocalPlayer against the server validator past a wall corner', () => {
  // A wall at x 200 to 204: steps of 1 m end where the server accepts, steps of 2 m or more cut
  // the corner and end where its path check refuses.
  it.each([
    ['350 degrees', 194, 101.25, 350, 1.5],
    ['340 degrees', 194, 102.5, 340, 1.5],
  ] as const)('%s: the frame end is accepted by MoveValidator', (_name, x, z, deg, dt) => {
    const rad = (deg * Math.PI) / 180;
    const p = new LocalPlayer(world);
    p.reset(x, z, 0);
    p.step(dt, go(Math.cos(rad), Math.sin(rad), true));
    expect(p.x).toBeLessThan(200.5);
    const v = new MoveValidator(world, { x: quantise(x), z: quantise(z), heading: 0 }, 0);
    const decision = v.move(
      { x: quantise(p.x), z: quantise(p.z), heading: p.heading, state: p.state },
      dt * 1000,
    );
    expect(decision).toEqual({ kind: 'accept' });
  });
});
