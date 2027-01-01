import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type Document, NodeIO } from '@gltf-transform/core';
import { PNG } from 'pngjs';
import { rigDocument } from './rigTesting';

export function png(pixel: (x: number, y: number) => [number, number, number]): Uint8Array {
  const image = new PNG({ width: 16, height: 16 });
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const [r, g, b] = pixel(x, y);
      image.data.set([r, g, b, 255], (y * 16 + x) * 4);
    }
  }
  return new Uint8Array(PNG.sync.write(image));
}

/** Maps whose statistics can be worked out by hand: channels are constant or take two values. */
export const MAPS: Record<string, Uint8Array> = {
  'maps/body_basecolor.png': png((x, y) => [(x + y) % 2 ? 200 : 40, 90, 60]),
  'maps/body_normal.png': png((x) => [128, x % 2 ? 160 : 96, 255]),
  'maps/body_orm.png': png((_, y) => [255, y % 2 ? 200 : 100, 0]),
  'maps/body_mask.png': png((x, y) => [x < 8 ? 255 : 0, y < 8 ? 255 : 0, (x + y) % 2 ? 255 : 0]),
};

export const BODY = {
  baseColor: 'maps/body_basecolor.png',
  normal: 'maps/body_normal.png',
  orm: 'maps/body_orm.png',
  tintMask: 'maps/body_mask.png',
  tinted: true,
};

/**
 * A Blender export whose material carries leftover factors that the baked maps replace. A normal
 * scale or an occlusion strength cannot be left over: it lives on a texture reference, and the
 * export has no textures.
 */
export function exportedDocument(): Document {
  const doc = rigDocument({ material: 'mat_body' });
  doc
    .getRoot()
    .listMaterials()[0]
    .setBaseColorFactor([0.2, 0.4, 0.6, 1])
    .setMetallicFactor(0.3)
    .setRoughnessFactor(0.7);
  return doc;
}

export interface Stage {
  doc?: Document;
  /** The materials file; a string is written as it is, for tests of broken files. */
  materials?: unknown;
  maps?: Record<string, Uint8Array>;
}

/** Write what a Blender run leaves in its `--out` folder: the GLB, the materials file and the maps. */
export async function stage(folder: string, options: Stage = {}): Promise<void> {
  await mkdir(folder, { recursive: true });
  await writeFile(
    path.join(folder, 'fixture.glb'),
    await new NodeIO().writeBinary(options.doc ?? exportedDocument()),
  );
  const materials = options.materials ?? { version: 1, materials: { mat_body: BODY } };
  await writeFile(
    path.join(folder, 'fixture.materials.json'),
    typeof materials === 'string' ? materials : JSON.stringify(materials),
  );
  for (const [file, bytes] of Object.entries(options.maps ?? MAPS)) {
    await mkdir(path.dirname(path.join(folder, file)), { recursive: true });
    await writeFile(path.join(folder, file), bytes);
  }
}
