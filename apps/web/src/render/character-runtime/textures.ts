import {
  RGBA_ASTC_4x4_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBA_S3TC_DXT1_Format,
  RGBA_S3TC_DXT5_Format,
  RGB_ETC1_Format,
  RGB_ETC2_Format,
  RGB_S3TC_DXT1_Format,
  RGBAFormat,
  type CompressedTexture,
  type Texture,
  type WebGLRenderer,
} from 'three';
import type { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { CharacterRuntimeError } from './errors';
import type { TextureInfo, TextureLedger } from './ledger';
import { runAll } from './total';

const LABELS = new Map<number, string>([
  [RGBA_ASTC_4x4_Format, 'ASTC_4x4'],
  [RGBA_BPTC_Format, 'BC7'],
  [RGBA_S3TC_DXT5_Format, 'BC3'],
  [RGBA_S3TC_DXT1_Format, 'BC1'],
  [RGB_S3TC_DXT1_Format, 'BC1'],
  [RGBA_ETC2_EAC_Format, 'ETC2_RGBA'],
  [RGB_ETC2_Format, 'ETC2_RGB'],
  [RGB_ETC1_Format, 'ETC1'],
  [RGBAFormat, 'RGBA8'],
]);

// What the browser uploaded for a decoded texture: its format label, size and mip levels, read
// from the decoded texture itself.
export function textureInfo(texture: Texture): TextureInfo {
  const format = LABELS.get(texture.format) ?? `three format ${texture.format}`;
  const mipmaps = (texture as CompressedTexture).mipmaps;
  const first = mipmaps?.[0] ?? texture.image;
  return {
    format,
    width: first?.width ?? 0,
    height: first?.height ?? 0,
    levels: mipmaps?.length || 1,
  };
}

// The one name a texture has however a pack spells its address (`a/../b` is `b`).
export function textureKey(url: string): string {
  return new URL(url, globalThis.location?.href ?? 'http://localhost/').href;
}

type Done = (texture: CompressedTexture) => void;
type Failed = (error: unknown) => void;

// Every texture file is fetched and decoded once however many packs name it. A lease is what one
// pack holds: it serves the glTF loader, and when the pack is built it takes a hold on each of its
// textures in the ledger; the last lease to let go of a texture disposes it.
export class TexturePool {
  private readonly pending = new Map<string, Promise<CompressedTexture>>();
  private readonly decoded = new Map<string, CompressedTexture>();

  constructor(
    private readonly loader: KTX2Loader,
    readonly ledger: TextureLedger,
  ) {}

  lease(): TextureLease {
    return new TextureLease(this);
  }

  fetch(url: string): Promise<CompressedTexture> {
    const key = textureKey(url);
    let promise = this.pending.get(key);
    if (!promise) {
      promise = new Promise<CompressedTexture>((resolve, reject) => {
        this.loader.load(url, resolve, undefined, reject);
      }).then((texture) => {
        this.decoded.set(key, texture);
        return texture;
      });
      // a failed fetch is forgotten, so the next ask tries again
      promise.catch(() => this.pending.delete(key));
      this.pending.set(key, promise);
    }
    return promise;
  }

  textureOf(key: string): CompressedTexture | undefined {
    return this.decoded.get(key);
  }

  drop(key: string): void {
    const texture = this.decoded.get(key);
    this.decoded.delete(key);
    this.pending.delete(key);
    texture?.dispose();
  }

  // Every texture is disposed even when a dispose listener throws; the first error is rethrown.
  dispose(): void {
    const keys = [...this.decoded.keys()];
    this.pending.clear();
    runAll(keys.map((key) => () => this.drop(key)));
  }
}

export class TextureLease {
  private readonly requested = new Set<string>();
  private held: string[] = [];

  constructor(private readonly pool: TexturePool) {}

  // The loader handed to the glTF loader: the only method it calls on it.
  readonly loader = {
    load: (url: string, onLoad: Done, _progress?: unknown, onError?: Failed): void => {
      this.requested.add(textureKey(url));
      this.pool.fetch(url).then(onLoad, onError);
    },
  };

  // Called once the pack is parsed: holds every texture it asked for and puts it on the GPU, so
  // the cost is paid at load and not in the first frame that draws it.
  commit(renderer: WebGLRenderer): void {
    for (const key of this.requested) {
      const texture = this.pool.textureOf(key);
      if (!texture)
        throw new CharacterRuntimeError('bad-pack', `texture ${key} was asked for and not decoded`);
      this.pool.ledger.acquire(key, textureInfo(texture));
      this.held.push(key);
      renderer.initTexture(texture);
    }
  }

  // Lets go of what commit took, or cleans up after a pack that failed before it.
  release(): void {
    const held = this.held;
    const requested = [...this.requested];
    this.held = [];
    this.requested.clear();
    runAll([
      ...held.map((key) => () => {
        if (this.pool.ledger.release(key)) this.pool.drop(key);
      }),
      ...requested
        .filter((key) => !held.includes(key))
        .map((key) => () => {
          if (!this.pool.ledger.holds(key)) this.pool.drop(key);
        }),
    ]);
  }
}
