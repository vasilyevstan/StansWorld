import type { DataTexture, Group, InstancedMesh, MeshLambertMaterial } from 'three';
import type { BandSpec } from '@stansworld/characters';

export interface SleepBandOptions {
  // The most instances drawn at once; more are counted in `dropped` and not drawn.
  capacity?: number;
}

// The band of every sleeper that wears one type of headwear: one shared mask texture, one shared
// material and one InstancedMesh per copy of the text, so the whole crowd costs one draw call per
// copy. It draws the instances it is given (which sleepers is the scene's policy); each is the
// head joint's bind-to-posed matrix in scene axes.
export class SleepBandLayer {
  readonly object!: Group;
  readonly meshes!: readonly InstancedMesh[];
  readonly material!: MeshLambertMaterial;
  readonly mask!: DataTexture;
  dropped = 0;

  constructor(_spec: BandSpec, _options: SleepBandOptions = {}) {
    throw new Error('not implemented');
  }

  get count(): number {
    throw new Error('not implemented');
  }

  // `matrices` holds 16 numbers (column-major) per instance.
  setInstances(_matrices: ArrayLike<number>): void {
    throw new Error('not implemented');
  }

  // 0 is day, 1 is night: the letters glow by night.
  setNight(_night: number): void {
    throw new Error('not implemented');
  }

  // Test passes: the ink as white on black and the strip as its coverage, with no light.
  setFlat(_on: boolean): void {
    throw new Error('not implemented');
  }

  // Idempotent from its first instruction; every release runs and the first error is the one thrown.
  dispose(): void {
    throw new Error('not implemented');
  }
}
