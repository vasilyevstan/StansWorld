import path from 'node:path';
import type { GltfJson } from './gltfJson';

export const MAP_SLOTS = ['baseColor', 'normal', 'orm', 'tintMask'] as const;
export type MapSlot = (typeof MAP_SLOTS)[number];

/** Slots every material must declare; `tintMask` is required only when the part is tinted. */
const REQUIRED_SLOTS = ['baseColor', 'normal', 'orm'] as const;

/** One material of a pack: the baked maps, as paths relative to the stage folder. */
export interface MaterialSpec {
  baseColor?: string;
  normal?: string;
  orm?: string;
  tintMask?: string;
  tinted?: boolean;
}

/** `<pack>.materials.json`: what Blender bakes and the optimiser binds to the named materials. */
export interface MaterialsFile {
  version: 1;
  materials: Record<string, MaterialSpec>;
}

export class MaterialsError extends Error {
  override name = 'MaterialsError';
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Strict shape check. A missing slot is not an error here; G8 reports it as a finding. */
export function parseMaterials(value: unknown): MaterialsFile {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.materials)) {
    throw new MaterialsError('a materials file must be {"version": 1, "materials": {...}}');
  }
  const known = new Set<string>([...MAP_SLOTS, 'tinted']);
  const entries: [string, MaterialSpec][] = [];
  for (const [name, raw] of Object.entries(value.materials)) {
    if (!isRecord(raw)) throw new MaterialsError(`material "${name}" must be an object`);
    for (const key of Object.keys(raw)) {
      if (!known.has(key))
        throw new MaterialsError(`material "${name}" has an unknown key "${key}"`);
    }
    const spec: MaterialSpec = {};
    for (const slot of MAP_SLOTS) {
      const file = raw[slot];
      if (file === undefined) continue;
      if (typeof file !== 'string' || file === '') {
        throw new MaterialsError(`material "${name}": ${slot} must be a file path`);
      }
      spec[slot] = file;
    }
    if (raw.tinted !== undefined) {
      if (typeof raw.tinted !== 'boolean') {
        throw new MaterialsError(`material "${name}": tinted must be true or false`);
      }
      spec.tinted = raw.tinted;
    }
    entries.push([name, spec]);
  }
  // `fromEntries` creates own properties, so a material named `__proto__` is an entry, not the table's prototype.
  return { version: 1, materials: Object.fromEntries(entries) };
}

/** A material of the file by its own name; inherited names such as `constructor` are not materials. */
export function specOf(file: MaterialsFile, name: string): MaterialSpec | undefined {
  return Object.hasOwn(file.materials, name) ? file.materials[name] : undefined;
}

/** Resolve a path from a materials file; anything that leaves the stage folder is refused. */
export function resolveInside(root: string, relative: string): string {
  const base = path.resolve(root);
  const resolved = path.resolve(base, relative);
  if (path.isAbsolute(relative) || !resolved.startsWith(base + path.sep)) {
    throw new MaterialsError(`path "${relative}" leaves the stage folder`);
  }
  return resolved;
}

/** G8 (slots): every material declares baseColor, normal and orm, plus tintMask when tinted. */
export function checkMaterialSlots(file: MaterialsFile): string[] {
  const findings: string[] = [];
  for (const [name, spec] of Object.entries(file.materials)) {
    for (const slot of REQUIRED_SLOTS) {
      if (!spec[slot]) findings.push(`material "${name}" declares no ${slot} map`);
    }
    if (spec.tinted && !spec.tintMask) {
      findings.push(`material "${name}" is tinted but declares no tintMask map`);
    }
  }
  return findings;
}

/**
 * G8 (textures in the glTF): every material a primitive uses binds a baseColor, a
 * metallicRoughness, a normal and an occlusion texture, or the finished pack draws it flat. One
 * finding per material, naming what is missing in that order. A primitive without a material, or
 * with one that does not exist, is left to the binding check. Whether a tint mask is bound cannot
 * be told from the glTF (it is a custom slot), so it stays with the materials file.
 */
export function checkMaterialTextures(json: GltfJson): string[] {
  const materials = json.materials ?? [];
  const used = new Set<number>();
  for (const mesh of json.meshes ?? []) {
    for (const primitive of mesh.primitives) {
      if (primitive.material !== undefined) used.add(primitive.material);
    }
  }
  const findings: string[] = [];
  for (const [index, material] of materials.entries()) {
    if (!used.has(index)) continue;
    const missing = [
      ['baseColor', material.pbrMetallicRoughness?.baseColorTexture],
      ['metallicRoughness', material.pbrMetallicRoughness?.metallicRoughnessTexture],
      ['normal', material.normalTexture],
      ['occlusion', material.occlusionTexture],
    ].flatMap(([slot, texture]) => (texture ? [] : [slot]));
    if (missing.length > 0) {
      findings.push(
        `material "${material.name ?? index}" has no ${missing.join(', ')} texture${missing.length > 1 ? 's' : ''}`,
      );
    }
  }
  return findings;
}

/**
 * G8 (bindings): every primitive names a material that exists. A primitive without one is drawn
 * with the default white material and is invisible to the map and density gates.
 */
export function checkMaterialBindings(json: GltfJson): string[] {
  const findings: string[] = [];
  const materials = json.materials ?? [];
  for (const [meshIndex, mesh] of (json.meshes ?? []).entries()) {
    for (const [index, primitive] of mesh.primitives.entries()) {
      const where = `mesh "${mesh.name ?? meshIndex}" primitive ${index}`;
      if (primitive.material === undefined) findings.push(`${where} has no material`);
      else if (!materials[primitive.material]) {
        findings.push(`${where} uses material ${primitive.material}, which does not exist`);
      }
    }
  }
  return findings;
}
