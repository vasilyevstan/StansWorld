import type { DensityMeasurement } from './density';
import { diskReader, listFiles } from './files';
import type { PackCheck } from './format';
import { sha256Hex } from './maps';
import { MAP_SLOTS, type MapSlot } from './materials';

export const MANIFEST_NAME = 'manifest.json';

export interface FileEntry {
  bytes: number;
  sha256: string;
}

/** A shared texture file with what the build knew about its source image. */
export interface TextureEntry extends FileEntry {
  slot: MapSlot;
  width: number;
  height: number;
  levels: number;
  model: 'etc1s' | 'uastc';
  /** Hash of the source pixels and size (not of the KTX2 file), so a re-encoded copy is found. */
  sourceSha256: string;
  /** Per R, G, B channel on the 0 to 255 scale and the share at or above 128 (G8). */
  std: [number, number, number];
  coverage: [number, number, number];
}

export interface PackEntry {
  target: string;
  /** Every file the pack uses, its own .gltf included. */
  files: string[];
  /** Measured before compression, which rewrites the UVs and bind matrices (G9). */
  density: DensityMeasurement[];
}

/** `apps/web/public/assets/manifest.json`: every runtime file, its hash, and which pack uses it. */
export interface Manifest {
  version: 1;
  files: Record<string, FileEntry>;
  textures: Record<string, TextureEntry>;
  packs: Record<string, PackEntry>;
}

export class ManifestError extends Error {
  override name = 'ManifestError';
}

export const emptyManifest = (): Manifest => ({ version: 1, files: {}, textures: {}, packs: {} });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function fail(where: string, what: string): never {
  throw new ManifestError(`${where} ${what}`);
}

function object(value: unknown, where: string, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) return fail(where, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail(where, `has an unknown key "${key}"`);
  }
  return value;
}

const text = (value: unknown, where: string): string =>
  typeof value === 'string' && value !== '' ? value : fail(where, 'must be a non-empty string');

const count = (value: unknown, where: string): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : fail(where, 'must be a non-negative integer');

const real = (value: unknown, where: string): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fail(where, 'must be a number');

function triple(value: unknown, where: string): [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) return fail(where, 'must be three numbers');
  return [real(value[0], where), real(value[1], where), real(value[2], where)];
}

const sha = (value: unknown, where: string): string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
    ? value
    : fail(where, 'must be a SHA-256 in lower-case hex');

/** A path relative to the asset root: no empty, "." or ".." segment (so no leading slash) and no backslash. */
function relativePath(value: string, where: string): string {
  if (value.includes('\\') || value.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    fail(where, `"${value}" is not a plain relative path`);
  }
  return value;
}

function table<T>(
  value: unknown,
  where: string,
  read: (item: unknown, at: string) => T,
): Record<string, T> {
  if (!isRecord(value)) return fail(where, 'must be an object');
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [
      relativePath(name, where),
      read(item, `${where}["${name}"]`),
    ]),
  );
}

const fileEntry = (value: unknown, where: string): FileEntry => {
  const item = object(value, where, ['bytes', 'sha256']);
  return {
    bytes: count(item.bytes, `${where}.bytes`),
    sha256: sha(item.sha256, `${where}.sha256`),
  };
};

const textureEntry = (value: unknown, where: string): TextureEntry => {
  const item = object(value, where, [
    'bytes',
    'sha256',
    'slot',
    'width',
    'height',
    'levels',
    'model',
    'sourceSha256',
    'std',
    'coverage',
  ]);
  const slot = item.slot;
  if (typeof slot !== 'string' || !(MAP_SLOTS as readonly string[]).includes(slot)) {
    fail(`${where}.slot`, `must be one of ${MAP_SLOTS.join(', ')}`);
  }
  if (item.model !== 'etc1s' && item.model !== 'uastc')
    fail(`${where}.model`, 'must be etc1s or uastc');
  return {
    ...fileEntry({ bytes: item.bytes, sha256: item.sha256 }, where),
    slot: slot as MapSlot,
    width: count(item.width, `${where}.width`),
    height: count(item.height, `${where}.height`),
    levels: count(item.levels, `${where}.levels`),
    model: item.model as 'etc1s' | 'uastc',
    sourceSha256: sha(item.sourceSha256, `${where}.sourceSha256`),
    std: triple(item.std, `${where}.std`),
    coverage: triple(item.coverage, `${where}.coverage`),
  };
};

const densityEntry = (value: unknown, where: string): DensityMeasurement => {
  const item = object(value, where, ['node', 'band', 'material', 'pxPerMetre', 'triangles']);
  const band = item.band;
  if (band !== null && !['lodH', 'lod0', 'lod1', 'lod2'].includes(band as string)) {
    fail(`${where}.band`, 'must be a LOD band or null');
  }
  return {
    node: text(item.node, `${where}.node`),
    band: band as DensityMeasurement['band'],
    material: text(item.material, `${where}.material`),
    pxPerMetre: real(item.pxPerMetre, `${where}.pxPerMetre`),
    triangles: count(item.triangles, `${where}.triangles`),
  };
};

const packEntry = (value: unknown, where: string): PackEntry => {
  const item = object(value, where, ['target', 'files', 'density']);
  if (!Array.isArray(item.files) || !Array.isArray(item.density)) {
    return fail(where, 'must list files and density');
  }
  return {
    target: text(item.target, `${where}.target`),
    files: item.files.map((file, i) => relativePath(text(file, `${where}.files[${i}]`), where)),
    density: item.density.map((d, i) => densityEntry(d, `${where}.density[${i}]`)),
  };
};

/** Strict read of a committed manifest; anything unexpected is a `ManifestError`, never a crash. */
export function parseManifest(source: string): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    throw new ManifestError(`${MANIFEST_NAME} is not valid JSON`);
  }
  const top = object(raw, MANIFEST_NAME, ['version', 'files', 'textures', 'packs']);
  if (top.version !== 1) fail(MANIFEST_NAME, 'version must be 1');
  return {
    version: 1,
    files: table(top.files, 'files', fileEntry),
    textures: table(top.textures, 'textures', textureEntry),
    packs: table(top.packs, 'packs', packEntry),
  };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys(value[key])]),
    );
  }
  return value;
}

/** Stable text: keys sorted, two-space indent, trailing newline, so equal manifests are equal bytes. */
export function serialiseManifest(manifest: Manifest): string {
  return `${JSON.stringify(sortKeys(manifest), null, 2)}\n`;
}

/** What only the build knows: the target, each texture's source, and the density measurements. */
export interface BuildRecord {
  target: string;
  textures: Record<string, Pick<TextureEntry, 'slot' | 'sourceSha256' | 'std' | 'coverage'>>;
  density: DensityMeasurement[];
}

export interface PackResult {
  /** The pack's .gltf path, which is also its key in the manifest. */
  key: string;
  entry: PackEntry;
  files: Record<string, FileEntry>;
  textures: Record<string, TextureEntry>;
}

/** Hash every file of a checked pack and combine it with the build record. */
export async function describePack(
  root: string,
  gltfPath: string,
  pack: PackCheck,
  record: BuildRecord,
): Promise<PackResult> {
  const read = diskReader(root);
  const files: Record<string, FileEntry> = {};
  for (const file of [...pack.files].sort()) {
    const bytes = await read(file);
    if (!bytes) throw new Error(`cannot describe ${file}: the file is missing`);
    files[file] = { bytes: bytes.length, sha256: sha256Hex(bytes) };
  }
  const textures: Record<string, TextureEntry> = {};
  for (const [file, info] of pack.textures) {
    const built = record.textures[file];
    if (!built) throw new Error(`the build record has nothing for texture ${file}`);
    textures[file] = {
      ...files[file],
      ...built,
      width: info.width,
      height: info.height,
      levels: info.levels,
      model: info.model,
    };
  }
  return {
    key: gltfPath,
    entry: { target: record.target, files: Object.keys(files), density: [...record.density] },
    files,
    textures,
  };
}

/**
 * Add or replace one pack. Files that no pack uses any more leave the manifest and are returned as
 * `obsolete`, so the caller can delete them from the asset folder.
 */
export function mergePack(
  manifest: Manifest,
  result: PackResult,
): { manifest: Manifest; obsolete: string[] } {
  const packs = { ...manifest.packs, [result.key]: result.entry };
  const referenced = new Set(Object.values(packs).flatMap((pack) => pack.files));
  const keep = <T>(table: Record<string, T>) =>
    Object.fromEntries(Object.entries(table).filter(([file]) => referenced.has(file)));
  return {
    manifest: {
      version: 1,
      files: keep({ ...manifest.files, ...result.files }),
      textures: keep({ ...manifest.textures, ...result.textures }),
      packs,
    },
    obsolete: Object.keys(manifest.files)
      .filter((file) => !referenced.has(file))
      .sort(),
  };
}

/**
 * The hash chain: every listed file exists with the listed size and hash, nothing else is in the
 * folder, every texture sits under its content hash, and packs, files and textures agree.
 */
export async function verifyFiles(root: string, manifest: Manifest): Promise<string[]> {
  const findings: string[] = [];
  const read = diskReader(root);
  for (const [file, entry] of Object.entries(manifest.files)) {
    let bytes: Uint8Array | null;
    try {
      bytes = await read(file);
    } catch (error) {
      findings.push(`${file} cannot be read (${(error as Error).message})`);
      continue;
    }
    if (!bytes) {
      findings.push(`${file} is in the manifest but missing on disk`);
      continue;
    }
    if (bytes.length !== entry.bytes) {
      findings.push(`${file} is ${bytes.length} bytes, the manifest says ${entry.bytes}`);
    }
    if (sha256Hex(bytes) !== entry.sha256)
      findings.push(`${file} does not match its manifest hash`);
  }

  let listed: Awaited<ReturnType<typeof listFiles>> = { files: [], odd: [] };
  try {
    listed = await listFiles(root);
  } catch (error) {
    findings.push(`the folder cannot be listed (${(error as Error).message})`);
  }
  const { files: onDisk, odd } = listed;
  for (const file of onDisk) {
    if (file !== MANIFEST_NAME && !Object.hasOwn(manifest.files, file)) {
      findings.push(`${file} is on disk but not in the manifest (stray file)`);
    }
  }
  for (const file of odd) findings.push(`${file} is not a regular file`);

  for (const file of Object.keys(manifest.files)) {
    if (file.startsWith('tex/') && !Object.hasOwn(manifest.textures, file)) {
      findings.push(`${file} is in tex/ but has no texture entry in the manifest`);
    }
  }
  for (const [file, texture] of Object.entries(manifest.textures)) {
    const listed = Object.hasOwn(manifest.files, file) ? manifest.files[file] : undefined;
    if (!listed) {
      findings.push(`texture ${file} has an entry but is not in the manifest files`);
      continue;
    }
    if (file !== `tex/${listed.sha256.slice(0, 16)}.ktx2`) {
      findings.push(`texture ${file} is not named after its content hash`);
    }
    if (texture.sha256 !== listed.sha256 || texture.bytes !== listed.bytes) {
      findings.push(`texture ${file} disagrees with its file entry`);
    }
  }

  const referenced = new Set<string>();
  for (const [key, pack] of Object.entries(manifest.packs)) {
    if (!pack.files.includes(key)) findings.push(`pack ${key} does not list its own file`);
    for (const file of pack.files) {
      referenced.add(file);
      if (!Object.hasOwn(manifest.files, file)) {
        findings.push(`pack ${key} lists ${file}, which is not in the manifest files`);
      }
    }
  }
  for (const file of Object.keys(manifest.files)) {
    if (!referenced.has(file)) findings.push(`${file} is not used by any pack`);
  }
  return findings;
}
