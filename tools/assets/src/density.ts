import type { Document, Primitive } from '@gltf-transform/core';
import { type GltfJson, nodesOf } from './gltfJson';
import { type LodBand, bandOfNode } from './lod';

export interface TextureSize {
  width: number;
  height: number;
}

/** The texel density of one textured primitive of one node, in texels per metre. */
export interface DensityMeasurement {
  node: string;
  band: LodBand | null;
  material: string;
  pxPerMetre: number;
  triangles: number;
}

/** The minimum density for every material whose name matches, per LOD band. */
export interface DensityRule {
  material: RegExp;
  min: Partial<Record<LodBand, number>>;
}

const MIN_AREA = 1e-12;

function areas(
  primitive: Primitive,
  matrix: readonly number[] | null,
): { world: number; uv: number; triangles: number } {
  const position = primitive.getAttribute('POSITION');
  const uv = primitive.getAttribute('TEXCOORD_0');
  if (!position || !uv) return { world: 0, uv: 0, triangles: 0 };
  const indices = primitive.getIndices();
  const count = indices ? indices.getCount() : position.getCount();
  const point = [0, 0, 0];
  const corner = [0, 0];
  const read = (i: number) => {
    const vertex = indices ? indices.getScalar(i) : i;
    position.getElement(vertex, point);
    let [x, y, z] = point;
    if (matrix) {
      // Only the 3 x 3 part: an edge between two corners does not depend on the translation
      [x, y, z] = [
        matrix[0] * x + matrix[4] * y + matrix[8] * z,
        matrix[1] * x + matrix[5] * y + matrix[9] * z,
        matrix[2] * x + matrix[6] * y + matrix[10] * z,
      ];
    }
    uv.getElement(vertex, corner);
    return { x, y, z, u: corner[0], v: corner[1] };
  };
  let world = 0;
  let uvArea = 0;
  let triangles = 0;
  for (let i = 0; i + 2 < count; i += 3) {
    const a = read(i);
    const b = read(i + 1);
    const c = read(i + 2);
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const ez = b.z - a.z;
    const fx = c.x - a.x;
    const fy = c.y - a.y;
    const fz = c.z - a.z;
    const area = 0.5 * Math.hypot(ey * fz - ez * fy, ez * fx - ex * fz, ex * fy - ey * fx);
    triangles++;
    if (area < MIN_AREA) continue;
    world += area;
    uvArea += 0.5 * Math.abs((b.u - a.u) * (c.v - a.v) - (c.u - a.u) * (b.v - a.v));
  }
  return { world, uv: uvArea, triangles };
}

/**
 * G9: texture size times the square root of the UV area over the surface area, per primitive.
 * Skinned meshes are measured in bind space (their node transform is ignored); other meshes in
 * world space. Materials without a known texture size are not measured.
 */
export function measureDensity(
  doc: Document,
  sizes: ReadonlyMap<string, TextureSize>,
): DensityMeasurement[] {
  const found: DensityMeasurement[] = [];
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const matrix = node.getSkin() ? null : node.getWorldMatrix();
    for (const primitive of mesh.listPrimitives()) {
      const material = primitive.getMaterial()?.getName() ?? '';
      const size = sizes.get(material);
      if (!size) continue;
      const { world, uv, triangles } = areas(primitive, matrix);
      const density = world > 0 ? Math.sqrt(size.width * size.height) * Math.sqrt(uv / world) : 0;
      found.push({
        node: node.getName(),
        band: bandOfNode(node.getName()),
        material,
        pxPerMetre: Math.round(density * 10) / 10,
        triangles,
      });
    }
  }
  return found;
}

/**
 * The density rules of a pack. The band of a measurement is the band of its node's name, not the
 * one the manifest records: a recorded value must not decide which minimum applies.
 */
export function judgeDensity(
  measurements: readonly DensityMeasurement[],
  rules: readonly DensityRule[],
): string[] {
  const findings: string[] = [];
  for (const measured of measurements) {
    const band = bandOfNode(measured.node);
    if (!band) continue;
    for (const rule of rules) {
      const min = rule.material.test(measured.material) ? rule.min[band] : undefined;
      if (min !== undefined && measured.pxPerMetre < min) {
        findings.push(
          `"${measured.node}" material "${measured.material}": ${measured.pxPerMetre} px/m is ` +
            `below the ${min} px/m minimum for ${band}`,
        );
      }
    }
  }
  return findings;
}

/**
 * A rule that matches nothing judges nothing: without this, a pack that lost every measurement, or
 * a band no primitive is in, passes {@link judgeDensity}. Run it once the measurements could be made.
 * A measurement counts for the band of its node's name, whatever band the manifest records.
 */
export function checkDensityCoverage(
  measurements: readonly DensityMeasurement[],
  rules: readonly DensityRule[],
): string[] {
  const findings: string[] = [];
  for (const rule of rules) {
    for (const [band, min] of Object.entries(rule.min)) {
      const seen = measurements.some(
        (measured) => bandOfNode(measured.node) === band && rule.material.test(measured.material),
      );
      if (min !== undefined && !seen) {
        findings.push(
          `no texel density was measured for materials matching ${rule.material} in ${band} ` +
            `(the minimum is ${min} px/m)`,
        );
      }
    }
  }
  return findings;
}

/**
 * The recorded measurements must describe the pack: one per primitive, by node and material name,
 * each with the band its node's name gives (none for a node outside the LOD naming). A manifest
 * edited to hold fewer, more or other measurements than the pack has surfaces, or a band other
 * than the name's, fails.
 */
export function reconcileDensity(
  json: GltfJson,
  measurements: readonly DensityMeasurement[],
): string[] {
  const key = (node: string, material: string) => JSON.stringify([node, material]);
  const primitives = new Map<string, number>();
  for (const node of nodesOf(json)) {
    if (node.mesh === undefined) continue;
    for (const primitive of json.meshes?.[node.mesh]?.primitives ?? []) {
      const material =
        primitive.material === undefined ? undefined : json.materials?.[primitive.material]?.name;
      // A primitive without a material or a material name is reported by its own gate.
      if (!material) continue;
      const at = key(node.name ?? '', material);
      primitives.set(at, (primitives.get(at) ?? 0) + 1);
    }
  }
  const recorded = new Map<string, number>();
  for (const measured of measurements) {
    const at = key(measured.node, measured.material);
    recorded.set(at, (recorded.get(at) ?? 0) + 1);
  }
  const findings: string[] = [];
  for (const at of new Set([...primitives.keys(), ...recorded.keys()])) {
    const [node, material] = JSON.parse(at) as [string, string];
    const have = primitives.get(at) ?? 0;
    const said = recorded.get(at) ?? 0;
    if (have !== said) {
      findings.push(
        `"${node}" material "${material}": the pack has ${have} primitive${have === 1 ? '' : 's'} ` +
          `and the manifest records ${said} density measurement${said === 1 ? '' : 's'}`,
      );
    }
  }
  const bands = new Set<string>();
  for (const measured of measurements) {
    const named = bandOfNode(measured.node);
    if (measured.band !== named) {
      bands.add(
        `"${measured.node}" material "${measured.material}": the manifest records band ` +
          `${measured.band ?? 'none'}, but the node name says ${named ?? 'none'}`,
      );
    }
  }
  return [...findings, ...bands];
}
