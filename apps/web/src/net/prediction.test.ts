import { describe, expect, it } from 'vitest';
import { Motion } from '@stansworld/protocol';
import {
  MOTION_SPEED_MPS,
  Nav,
  createTestWorld,
  groundY,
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
