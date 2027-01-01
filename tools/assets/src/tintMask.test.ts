import { Document, type JSONDocument } from '@gltf-transform/core';
import { describe, expect, it } from 'vitest';
import { createIO } from './optimise';
import { syntheticKtx2 } from './packTesting';
import { png } from './stageTesting';
import { STANSWORLD_TINT_MASK, StansworldTintMask, type TintMask } from './tintMask';

const BASE_PNG = png(() => [10, 20, 30]);
const MASK_PNG = png(() => [255, 0, 0]);

function maskOf(doc: Document, material: number): TintMask | null {
  return doc.getRoot().listMaterials()[material].getExtension<TintMask>(STANSWORLD_TINT_MASK);
}

describe('STANSWORLD_tint_mask', () => {
  it('writes the mask as a material extension that points at its texture, and reads it back', async () => {
    const io = await createIO();
    const doc = new Document();
    const extension = doc.createExtension(StansworldTintMask);
    // The mask is the second texture, so a reader that took the first one would be caught.
    const base = doc.createTexture('base').setImage(BASE_PNG).setMimeType('image/png');
    const texture = doc.createTexture('mask').setImage(MASK_PNG).setMimeType('image/png');
    const tint = extension.createTintMask().setTintMaskTexture(texture);
    tint.setExtras({ regions: ['main', 'trim', 'accent'] });
    doc
      .createMaterial('mat_body')
      .setBaseColorTexture(base)
      .setExtension(STANSWORLD_TINT_MASK, tint);
    doc.createMaterial('mat_plain');

    const json = await io.writeJSON(doc);

    expect(json.json.extensionsUsed).toContain(STANSWORLD_TINT_MASK);
    expect(json.json.materials?.[0].extensions?.[STANSWORLD_TINT_MASK]).toEqual({
      tintMaskTexture: { index: 1 },
      extras: { regions: ['main', 'trim', 'accent'] },
    });
    expect(json.json.materials?.[1].extensions).toBeUndefined();

    const back = await io.readJSON(json);
    const mask = maskOf(back, 0);
    expect(mask?.getTintMaskTexture()?.getImage()).toEqual(MASK_PNG);
    expect(back.getRoot().listMaterials()[0].getBaseColorTexture()?.getImage()).toEqual(BASE_PNG);
    expect(mask?.getTintMaskTextureInfo()).not.toBeNull();
    expect(mask?.getExtras()).toEqual({ regions: ['main', 'trim', 'accent'] });
    expect(maskOf(back, 1)).toBeNull();
  });

  it('writes a mask that has no texture yet as an empty extension', async () => {
    const io = await createIO();
    const doc = new Document();
    const extension = doc.createExtension(StansworldTintMask);
    doc.createMaterial('mat_body').setExtension(STANSWORLD_TINT_MASK, extension.createTintMask());

    const json = await io.writeJSON(doc);

    expect(json.json.materials?.[0].extensions?.[STANSWORLD_TINT_MASK]).toEqual({});
    const mask = maskOf(await io.readJSON(json), 0);
    expect(mask?.getTintMaskTexture()).toBeNull();
    expect(mask?.getTintMaskTextureInfo()).toBeNull();
  });

  it('finds the texture of a mask that is stored as a KTX2 image', async () => {
    const ktx = syntheticKtx2({ model: 'etc1s', transfer: 'linear' });
    const json: JSONDocument = {
      json: {
        asset: { version: '2.0' },
        extensionsUsed: ['KHR_texture_basisu', STANSWORLD_TINT_MASK],
        extensionsRequired: ['KHR_texture_basisu'],
        materials: [
          {
            name: 'mat_body',
            extensions: { [STANSWORLD_TINT_MASK]: { tintMaskTexture: { index: 0 } } },
          },
        ],
        textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }],
        images: [{ uri: 'mask.ktx2', mimeType: 'image/ktx2' }],
      },
      resources: { 'mask.ktx2': new Uint8Array(ktx) },
    };

    const mask = maskOf(await (await createIO()).readJSON(json), 0);

    expect(mask?.getTintMaskTexture()?.getMimeType()).toBe('image/ktx2');
    expect(mask?.getTintMaskTexture()?.getImage()).toEqual(ktx);
  });
});
