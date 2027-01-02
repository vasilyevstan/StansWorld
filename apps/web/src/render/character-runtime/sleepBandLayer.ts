import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DataTexture,
  Group,
  InstancedMesh,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshLambertMaterial,
  RedFormat,
  UnsignedByteType,
} from 'three';
import { type BandSpec, bandGeometry, glyphMask } from '@stansworld/characters';
import { CharacterRuntimeError } from './errors';
import { runAll } from './total';

export interface SleepBandOptions {
  // The most instances drawn at once; more are counted in `dropped` and not drawn.
  capacity?: number;
}

const DEFAULT_CAPACITY = 64;
// The glow of the letters at full night, in the lit pass's linear units.
const NIGHT_GLOW = 1.5;

// The band of every sleeper that wears one type of headwear: one shared mask texture, one shared
// material and one InstancedMesh per copy of the text, so the whole crowd costs one draw call per
// copy. It draws the instances it is given (which sleepers is the scene's policy); each is the
// head joint's bind-to-posed matrix in scene axes. The strip sits 1 mm above the rim: its
// polygon offset and the depth buffer's resolution there (0.3 mm at 24 m with a 0.1 m near plane
// and 24 bits) keep it from flickering within the 24 m the band is meant to be drawn at.
export class SleepBandLayer {
  readonly object = new Group();
  readonly meshes: readonly InstancedMesh[];
  readonly material: MeshLambertMaterial;
  readonly mask: DataTexture;
  dropped = 0;
  private readonly capacity: number;
  private used = 0;
  private disposed = false;

  constructor(spec: BandSpec, options: SleepBandOptions = {}) {
    this.capacity = options.capacity ?? DEFAULT_CAPACITY;
    const { width, height, data } = glyphMask(spec);
    this.mask = new DataTexture(data, width, height, RedFormat, UnsignedByteType);
    this.mask.generateMipmaps = true;
    this.mask.minFilter = LinearMipmapLinearFilter;
    this.mask.magFilter = LinearFilter;
    this.mask.anisotropy = 4;
    this.mask.needsUpdate = true;

    const uniforms = {
      uBacking: { value: new Color(spec.backing) },
      uInk: { value: new Color(spec.ink) },
      uNight: { value: 0 },
      uFlat: { value: 0 },
    };
    this.material = new MeshLambertMaterial({
      map: this.mask,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.material.userData.uniforms = uniforms;
    this.material.customProgramCacheKey = () => 'stansworld-sleep-band';
    this.material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform vec3 uBacking;\nuniform vec3 uInk;\nuniform float uNight;\nuniform float uFlat;',
        )
        .replace(
          '#include <map_fragment>',
          'float bandInk = texture2D( map, vMapUv ).r;\ndiffuseColor.rgb = mix( uBacking, uInk, bandInk );',
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>\ntotalEmissiveRadiance += uInk * bandInk * uNight * ${NIGHT_GLOW.toFixed(2)};`,
        )
        .replace(
          '#include <dithering_fragment>',
          '#include <dithering_fragment>\nif ( uFlat > 0.5 ) gl_FragColor = vec4( bandInk, 1.0, 0.0, 1.0 );',
        );
    };

    this.object.name = 'sleep-band';
    this.meshes = spec.copies.map((_, copy) => {
      const band = bandGeometry(spec, copy);
      const geometry = new BufferGeometry();
      geometry.setAttribute('position', new BufferAttribute(band.positions, 3));
      geometry.setAttribute('normal', new BufferAttribute(band.normals, 3));
      geometry.setAttribute('uv', new BufferAttribute(band.uvs, 2));
      geometry.setIndex(new BufferAttribute(band.indices, 1));
      const mesh = new InstancedMesh(geometry, this.material, this.capacity);
      mesh.name = `sleep-band-${copy}`;
      mesh.count = 0;
      // The bounds of an instanced mesh are those of one instance: the crowd is culled by the scene.
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      this.object.add(mesh);
      return mesh;
    });
  }

  get count(): number {
    return this.used;
  }

  // `matrices` holds 16 numbers (column-major) per instance.
  setInstances(matrices: ArrayLike<number>): void {
    this.live();
    if (matrices.length % 16 !== 0) {
      throw new RangeError(`the instances are ${matrices.length} numbers, not a multiple of 16`);
    }
    const given = matrices.length / 16;
    this.used = Math.min(given, this.capacity);
    this.dropped = given - this.used;
    for (const mesh of this.meshes) {
      const array = mesh.instanceMatrix.array as Float32Array;
      for (let i = 0; i < this.used * 16; i++) array[i] = matrices[i];
      mesh.instanceMatrix.needsUpdate = true;
      mesh.count = this.used;
    }
  }

  // 0 is day, 1 is night: the letters glow by night.
  setNight(night: number): void {
    this.live();
    this.uniforms().uNight.value = Math.max(0, Math.min(1, night));
  }

  // Test passes: the ink as red and the strip as green, with no light and no tone mapping.
  setFlat(on: boolean): void {
    this.live();
    this.uniforms().uFlat.value = on ? 1 : 0;
  }

  // Idempotent from its first instruction; every release runs and the first error is the one thrown.
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    runAll([
      ...this.meshes.map((mesh) => () => mesh.geometry.dispose()),
      () => this.material.dispose(),
      () => this.mask.dispose(),
      ...this.meshes.map((mesh) => () => mesh.dispose()),
      () => this.object.removeFromParent(),
    ]);
  }

  private uniforms(): Record<'uNight' | 'uFlat', { value: number }> {
    return this.material.userData.uniforms;
  }

  private live(): void {
    if (this.disposed)
      throw new CharacterRuntimeError('disposed', 'the sleep band layer is disposed');
  }
}
