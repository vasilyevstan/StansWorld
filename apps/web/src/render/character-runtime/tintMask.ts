import type { Material, Texture } from 'three';
import type { GLTFLoaderPlugin, GLTFParser } from 'three/addons/loaders/GLTFLoader.js';
import { TINT_EXTENSION, tintMaskIndex } from './plan';

export { TINT_EXTENSION };

// The tint mask of a material is a texture of its own, named by the STANSWORLD_tint_mask material
// extension. It is not a map three.js knows, so the plugin loads it through the same texture path
// as the others (one fetch, one ledger entry) and leaves it at `material.userData.tintMask`.
export class TintMaskPlugin implements GLTFLoaderPlugin {
  readonly name = TINT_EXTENSION;

  constructor(private readonly parser: GLTFParser) {}

  async afterRoot(): Promise<void> {
    const defs: { name?: string; extensions?: Record<string, unknown> }[] =
      this.parser.json.materials ?? [];
    const textureCount: number = this.parser.json.textures?.length ?? 0;
    // Every reference is checked before any fetch starts, so a bad pack loads nothing more.
    const wanted = defs.flatMap((def, index) =>
      def.extensions?.[TINT_EXTENSION] === undefined
        ? []
        : [
            {
              index,
              texture: tintMaskIndex(
                def.name ?? `material ${index}`,
                def.extensions[TINT_EXTENSION],
                textureCount,
              ),
            },
          ],
    );
    await Promise.all(
      wanted.map(async ({ index, texture: textureIndex }) => {
        const [material, texture] = (await Promise.all([
          this.parser.getDependency('material', index),
          this.parser.getDependency('texture', textureIndex),
        ])) as [Material, Texture];
        material.userData.tintMask = texture;
      }),
    );
  }
}
