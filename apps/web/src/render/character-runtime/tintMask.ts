import type { Material, Texture } from 'three';
import type { GLTFLoaderPlugin, GLTFParser } from 'three/addons/loaders/GLTFLoader.js';

export const TINT_EXTENSION = 'STANSWORLD_tint_mask';

// The tint mask of a material is a texture of its own, named by the STANSWORLD_tint_mask material
// extension. It is not a map three.js knows, so the plugin loads it through the same texture path
// as the others (one fetch, one ledger entry) and leaves it at `material.userData.tintMask`.
export class TintMaskPlugin implements GLTFLoaderPlugin {
  readonly name = TINT_EXTENSION;

  constructor(private readonly parser: GLTFParser) {}

  async afterRoot(): Promise<void> {
    const defs: { extensions?: Record<string, { tintMaskTexture?: { index: number } }> }[] =
      this.parser.json.materials ?? [];
    await Promise.all(
      defs.map(async (def, index) => {
        const textureIndex = def.extensions?.[TINT_EXTENSION]?.tintMaskTexture?.index;
        if (textureIndex === undefined) return;
        const [material, texture] = (await Promise.all([
          this.parser.getDependency('material', index),
          this.parser.getDependency('texture', textureIndex),
        ])) as [Material, Texture];
        material.userData.tintMask = texture;
      }),
    );
  }
}
