import path from 'node:path';
import {
  KHR_DF_MODEL_ETC1S,
  KHR_DF_MODEL_UASTC,
  KHR_DF_TRANSFER_LINEAR,
  KHR_DF_TRANSFER_SRGB,
  KHR_SUPERCOMPRESSION_BASISLZ,
  KHR_SUPERCOMPRESSION_NONE,
  KHR_SUPERCOMPRESSION_ZSTD,
  VK_FORMAT_UNDEFINED,
  read,
} from 'ktx-parse';
import type { GltfJson, GltfTextureInfo } from './gltfJson';
import { checkGltfShape, isEntry } from './gltfShape';
import { sha256Hex } from './maps';
import type { MapSlot } from './materials';

/** Reads a file by its path relative to the asset root; null when it does not exist. */
export type ReadFile = (relativePath: string) => Promise<Uint8Array | null>;

export const REQUIRED_EXTENSIONS = ['EXT_meshopt_compression', 'KHR_texture_basisu'] as const;
/** Textures are shared by every pack, so they live in one folder under a content-hashed name. */
export const TEXTURE_NAME = /^tex\/[0-9a-f]{16}\.ktx2$/;

type Transfer = 'srgb' | 'linear';

/** How a material uses a texture; `emissive` is not one of the baked maps of the pipeline yet. */
export type TextureUse = MapSlot | 'emissive';

const TRANSFER_OF_USE: Record<TextureUse, Transfer> = {
  baseColor: 'srgb',
  emissive: 'srgb',
  normal: 'linear',
  orm: 'linear',
  tintMask: 'linear',
};

export interface KtxInfo {
  width: number;
  height: number;
  levels: number;
  model: 'etc1s' | 'uastc';
  transfer: Transfer;
}

/** G11 on one KTX2 file: Basis Universal only, 2D, complete mip chain, sizes a multiple of 4. */
export function inspectKtx2(bytes: Uint8Array): { info: KtxInfo | null; findings: string[] } {
  let container;
  try {
    container = read(bytes);
  } catch (error) {
    return { info: null, findings: [`is not a valid KTX2 file (${(error as Error).message})`] };
  }
  const findings: string[] = [];
  const { pixelWidth: width, pixelHeight: height } = container;
  const descriptor = container.dataFormatDescriptor[0];

  if (container.vkFormat !== VK_FORMAT_UNDEFINED) {
    findings.push(`has a plain vkFormat (${container.vkFormat}); only Basis Universal is allowed`);
  }
  let model: KtxInfo['model'] | null = null;
  if (descriptor?.colorModel === KHR_DF_MODEL_ETC1S) {
    model = 'etc1s';
    if (container.supercompressionScheme !== KHR_SUPERCOMPRESSION_BASISLZ) {
      findings.push('is ETC1S but not BasisLZ supercompressed');
    }
  } else if (descriptor?.colorModel === KHR_DF_MODEL_UASTC) {
    model = 'uastc';
    const scheme = container.supercompressionScheme;
    if (scheme !== KHR_SUPERCOMPRESSION_NONE && scheme !== KHR_SUPERCOMPRESSION_ZSTD) {
      findings.push(`is UASTC with supercompression scheme ${scheme}, expected none or zstd`);
    }
  } else {
    findings.push(`has colour model ${descriptor?.colorModel}, expected ETC1S or UASTC`);
  }
  let transfer: Transfer | null = null;
  if (descriptor?.transferFunction === KHR_DF_TRANSFER_SRGB) transfer = 'srgb';
  else if (descriptor?.transferFunction === KHR_DF_TRANSFER_LINEAR) transfer = 'linear';
  else
    findings.push(`has transfer function ${descriptor?.transferFunction}, expected sRGB or linear`);

  if (width < 1 || height < 1) {
    findings.push(`is ${width}x${height}; both sides must be above zero`);
  } else if (width % 4 !== 0 || height % 4 !== 0) {
    findings.push(`is ${width}x${height}; both sides must be a multiple of 4`);
  }
  if (container.faceCount !== 1 || container.layerCount > 0 || container.pixelDepth > 0) {
    findings.push('must be a plain 2D texture (no cube, array or 3D data)');
  }
  // ktx-parse stores as many levels as the header says (at least one), so the header is the count.
  const expected = Math.floor(Math.log2(Math.max(width, height))) + 1;
  if (width >= 1 && height >= 1 && container.levelCount !== expected) {
    findings.push(
      `has ${container.levels.length} mip levels (header says ${container.levelCount}), ` +
        `expected the complete chain of ${expected}`,
    );
  }
  const empty = container.levels.findIndex((level) => level.levelData.byteLength === 0);
  if (empty >= 0) findings.push(`has no data in mip level ${empty}`);
  const info =
    model && transfer ? { width, height, levels: container.levels.length, model, transfer } : null;
  return { info, findings };
}

/** A URI inside a pack, as a path relative to the asset root; null when it is not a plain relative path. */
export function resolveUri(gltfPath: string, uri: string): string | null {
  if (/[:\\?#%]/.test(uri) || uri.startsWith('/')) return null;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(gltfPath), uri));
  return resolved === '..' || resolved.startsWith('../') ? null : resolved;
}

function textureUsage(json: GltfJson): Map<number, Set<TextureUse>> {
  const usage = new Map<number, Set<TextureUse>>();
  const add = (info: GltfTextureInfo | undefined, use: TextureUse) => {
    if (!info) return;
    const set = usage.get(info.index) ?? new Set<TextureUse>();
    usage.set(info.index, set.add(use));
  };
  for (const material of json.materials ?? []) {
    add(material.pbrMetallicRoughness?.baseColorTexture, 'baseColor');
    add(material.emissiveTexture, 'emissive');
    add(material.pbrMetallicRoughness?.metallicRoughnessTexture, 'orm');
    add(material.normalTexture, 'normal');
    add(material.occlusionTexture, 'orm');
    add(material.extensions?.STANSWORLD_tint_mask?.tintMaskTexture, 'tintMask');
  }
  return usage;
}

export interface PackCheck {
  findings: string[];
  /** Root-relative paths the pack uses: its .gltf, .bin buffers and textures. */
  files: string[];
  textures: Map<string, KtxInfo>;
  /** What the pack's materials use each texture file for. */
  uses: Map<string, Set<TextureUse>>;
  /** The parsed .gltf, or null when it is missing or not JSON. */
  json: GltfJson | null;
}

/** The uncompressed twin of the meshopt data: declared in the .gltf, never stored as a file. */
function isMeshoptFallback(buffer: NonNullable<GltfJson['buffers']>[number]): boolean {
  const extension = buffer.extensions?.EXT_meshopt_compression as
    { fallback?: unknown } | undefined;
  return buffer.uri === undefined && extension?.fallback === true;
}

/** G11 on one runtime pack: a .gltf with external buffers and external, content-hashed .ktx2 textures. */
export async function checkRuntimePack(gltfPath: string, readFile: ReadFile): Promise<PackCheck> {
  const findings: string[] = [];
  const files = new Set([gltfPath]);
  const textures = new Map<string, KtxInfo>();
  const uses = new Map<string, Set<TextureUse>>();
  const fail = (message: string) => findings.push(`${gltfPath}: ${message}`);
  let parsed: unknown;
  // Null until the file is known to have the shape every later check reads.
  let json: GltfJson | null = null;
  const done = (): PackCheck => ({ findings, files: [...files], textures, uses, json });

  const source = await readFile(gltfPath);
  if (!source) {
    fail('file is missing');
    return done();
  }
  try {
    parsed = JSON.parse(new TextDecoder().decode(source));
  } catch {
    parsed = undefined;
  }
  if (!isEntry(parsed)) {
    fail('is not glTF JSON (runtime packs are .gltf files, not .glb)');
    return done();
  }
  const malformed = checkGltfShape(parsed);
  if (malformed.length > 0) {
    for (const message of malformed) fail(message);
    return done();
  }
  json = parsed as GltfJson;

  for (const extension of REQUIRED_EXTENSIONS) {
    if (!json.extensionsUsed?.includes(extension)) fail(`${extension} is not in extensionsUsed`);
    if (!json.extensionsRequired?.includes(extension))
      fail(`${extension} is not in extensionsRequired`);
  }
  if (
    (json.meshes?.length ?? 0) > 0 &&
    !json.bufferViews?.some((view) => view.extensions?.EXT_meshopt_compression)
  ) {
    fail('declares EXT_meshopt_compression but no buffer view is compressed');
  }

  const fallbacks = new Set<number>();
  for (const [index, buffer] of (json.buffers ?? []).entries()) {
    if (isMeshoptFallback(buffer)) {
      fallbacks.add(index);
      continue;
    }
    const file = buffer.uri === undefined ? null : resolveUri(gltfPath, buffer.uri);
    if (
      !file ||
      !file.endsWith('.bin') ||
      path.posix.dirname(file) !== path.posix.dirname(gltfPath)
    ) {
      fail(`buffer ${index} must be an external .bin next to the .gltf (uri: ${buffer.uri})`);
      continue;
    }
    files.add(file);
    const data = await readFile(file);
    if (!data) fail(`buffer file ${file} is missing`);
    else if (data.byteLength < (buffer.byteLength ?? 0)) {
      fail(
        `buffer file ${file} has ${data.byteLength} bytes, but buffer ${index} declares ${buffer.byteLength}`,
      );
    }
  }
  // The fallback has no data, so every view over it must be compressed, and the compressed bytes
  // must come from a stored buffer.
  for (const [index, view] of (json.bufferViews ?? []).entries()) {
    const compressed = view.extensions?.EXT_meshopt_compression as { buffer?: number } | undefined;
    if (fallbacks.has(view.buffer) && !compressed) {
      fail(`buffer view ${index} reads the meshopt fallback buffer but is not compressed`);
    }
    if (compressed?.buffer !== undefined && fallbacks.has(compressed.buffer)) {
      fail(
        `buffer view ${index} takes its compressed data from the fallback buffer, which is not stored`,
      );
    }
  }

  const usage = textureUsage(json);
  const imageUsage = new Map<number, Set<TextureUse>>();
  const usedImages = new Set<number>();
  for (const [index, texture] of (json.textures ?? []).entries()) {
    const image = texture.extensions?.KHR_texture_basisu?.source;
    if (texture.source !== undefined) {
      fail(`texture ${index} has a fallback image; only KHR_texture_basisu images are allowed`);
    }
    if (image === undefined) {
      fail(`texture ${index} has no KHR_texture_basisu image`);
      continue;
    }
    usedImages.add(image);
    const used = usage.get(index);
    if (!used) fail(`texture ${index} is not used by any material`);
    const merged = imageUsage.get(image) ?? new Set<TextureUse>();
    used?.forEach((use) => merged.add(use));
    imageUsage.set(image, merged);
  }

  // Two images can name one file: it is inspected once and judged on everything that uses it.
  const inspectedFiles = new Map<string, KtxInfo | null>();
  for (const [index, image] of (json.images ?? []).entries()) {
    if (!usedImages.has(index)) fail(`image ${index} is not used by any texture`);
    if (image.bufferView !== undefined || image.uri === undefined) {
      fail(`image ${index} is embedded; only external .ktx2 files are allowed`);
      continue;
    }
    const file = resolveUri(gltfPath, image.uri);
    if (!file || !TEXTURE_NAME.test(file)) {
      fail(`image ${index} must be tex/<16 hex digits>.ktx2 (uri: ${image.uri})`);
      continue;
    }
    if (image.mimeType !== 'image/ktx2') {
      fail(`image ${index} has mime type ${image.mimeType}, expected image/ktx2`);
    }
    files.add(file);
    if (!inspectedFiles.has(file)) {
      const data = await readFile(file);
      if (!data) {
        fail(`texture file ${file} is missing`);
        inspectedFiles.set(file, null);
      } else {
        if (sha256Hex(data).slice(0, 16) !== path.posix.basename(file, '.ktx2')) {
          fail(`${file} does not match its content hash`);
        }
        const inspected = inspectKtx2(data);
        for (const message of inspected.findings) fail(`${file} ${message}`);
        inspectedFiles.set(file, inspected.info);
      }
    }
    const info = inspectedFiles.get(file);
    if (!info) continue;
    textures.set(file, info);
    const merged = uses.get(file) ?? new Set<TextureUse>();
    imageUsage.get(index)?.forEach((use) => merged.add(use));
    uses.set(file, merged);
  }
  for (const [file, info] of textures) {
    const transfers = new Set([...(uses.get(file) ?? [])].map((use) => TRANSFER_OF_USE[use]));
    if (transfers.size > 1) {
      fail(`${file} is used both as a colour texture and as a data texture`);
    } else if (transfers.size === 1 && !transfers.has(info.transfer)) {
      fail(`${file} is stored as ${info.transfer} but used as ${[...transfers][0]}`);
    }
  }
  return done();
}
