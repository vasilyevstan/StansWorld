import {
  Extension,
  ExtensionProperty,
  PropertyType,
  TextureChannel,
  TextureInfo,
  type GLTF,
  type IProperty,
  type Nullable,
  type ReaderContext,
  type Texture,
  type WriterContext,
} from '@gltf-transform/core';

export const STANSWORLD_TINT_MASK = 'STANSWORLD_tint_mask';

interface ITintMask extends IProperty {
  tintMaskTexture: Texture;
  tintMaskTextureInfo: TextureInfo;
}

/** Material extension: the R, G and B channels mark the main, trim and accent colourway regions. */
export class TintMask extends ExtensionProperty<ITintMask> {
  static EXTENSION_NAME = STANSWORLD_TINT_MASK;
  declare extensionName: typeof STANSWORLD_TINT_MASK;
  declare propertyType: 'TintMask';
  declare parentTypes: [PropertyType.MATERIAL];

  protected init(): void {
    this.extensionName = STANSWORLD_TINT_MASK;
    this.propertyType = 'TintMask';
    this.parentTypes = [PropertyType.MATERIAL];
  }

  protected getDefaults(): Nullable<ITintMask> {
    return Object.assign(super.getDefaults() as IProperty, {
      tintMaskTexture: null,
      tintMaskTextureInfo: new TextureInfo(this.graph, 'tintMaskTextureInfo'),
    });
  }

  getTintMaskTexture(): Texture | null {
    return this.getRef('tintMaskTexture');
  }

  getTintMaskTextureInfo(): TextureInfo | null {
    return this.getRef('tintMaskTexture') ? this.getRef('tintMaskTextureInfo') : null;
  }

  setTintMaskTexture(texture: Texture | null): this {
    return this.setRef('tintMaskTexture', texture, {
      channels: TextureChannel.R | TextureChannel.G | TextureChannel.B,
      isColor: false,
    });
  }
}

interface TintMaskDef {
  extras?: unknown;
  tintMaskTexture?: GLTF.ITextureInfo;
}

export class StansworldTintMask extends Extension {
  static readonly EXTENSION_NAME = STANSWORLD_TINT_MASK;
  readonly extensionName = STANSWORLD_TINT_MASK;
  readonly prereadTypes = [PropertyType.MESH];
  readonly prewriteTypes = [PropertyType.MESH];

  createTintMask(): TintMask {
    return new TintMask(this.document.getGraph());
  }

  read(): this {
    return this;
  }

  write(): this {
    return this;
  }

  preread(context: ReaderContext): this {
    const json = context.jsonDoc.json;
    (json.materials ?? []).forEach((materialDef, materialIndex) => {
      const def = materialDef.extensions?.[STANSWORLD_TINT_MASK] as TintMaskDef | undefined;
      if (!def) return;
      const tint = this.createTintMask();
      context.materials[materialIndex].setExtension(STANSWORLD_TINT_MASK, tint);
      if (def.extras) tint.setExtras(def.extras as Record<string, unknown>);
      if (def.tintMaskTexture !== undefined) {
        const textureDef = json.textures?.[def.tintMaskTexture.index];
        const basisu = textureDef?.extensions?.KHR_texture_basisu as
          { source?: number } | undefined;
        const source = textureDef?.source ?? basisu?.source;
        tint.setTintMaskTexture(context.textures[source as number]);
        context.setTextureInfo(tint.getTintMaskTextureInfo()!, def.tintMaskTexture);
      }
    });
    return this;
  }

  prewrite(context: WriterContext): this {
    const json = context.jsonDoc.json;
    for (const material of this.document.getRoot().listMaterials()) {
      const tint = material.getExtension<TintMask>(STANSWORLD_TINT_MASK);
      if (!tint) continue;
      const materialDef = json.materials![context.materialIndexMap.get(material)!];
      const def = context.createPropertyDef(tint) as TintMaskDef;
      materialDef.extensions = materialDef.extensions || {};
      materialDef.extensions[STANSWORLD_TINT_MASK] = def;
      const texture = tint.getTintMaskTexture();
      if (texture) {
        def.tintMaskTexture = context.createTextureInfoDef(texture, tint.getTintMaskTextureInfo()!);
      }
    }
    return this;
  }
}
