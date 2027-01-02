import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Document } from '@gltf-transform/core';
import { KHRTextureBasisu } from '@gltf-transform/extensions';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type PackChecks, checkPackStructure, checkRuntimeAssets } from './check';
import { diskReader } from './files';
import { checkRuntimePack } from './format';
import type { GltfJson } from './gltfJson';
import { createIO } from './loader';
import { type RgbaImage, decodePng, imageSha256, sha256Hex } from './maps';
import { type MapSlot, MaterialsError } from './materials';
import {
  type OptimiseOptions,
  compareTriangles,
  optimise,
  verifyCompression,
  vertexTotal,
} from './optimise';
import { SLOT_KTX, snapshot, syntheticKtx2 } from './packTesting';
import { assembleTree } from './release';
import { node, rigDocument, testContract } from './rigTesting';
import { BODY, MAPS, type Stage, exportedDocument, png, stage } from './stageTesting';

const BANDS = ['lod0', 'lod1', 'lod2'] as const;

const checks: PackChecks = {
  parts: { required: ['body'], bands: BANDS },
  composition: ['body'],
  bands: BANDS,
  rig: testContract,
  density: [{ material: /^mat_/, min: { lod0: 50, lod1: 50, lod2: 50 } }],
};

/** The checks for a model with a body and a hair part. */
const twoPartChecks: PackChecks = {
  ...checks,
  parts: { required: ['body', 'hair'], bands: BANDS },
  composition: ['body', 'hair'],
};

let scratch: string;
const at = (...parts: string[]) => path.join(scratch, ...parts);

beforeEach(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'sw-optimise-'));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

/** A stand-in for `ktx`: a structurally valid KTX2 whose bytes depend on the map's pixels. */
function recordingEncoder() {
  const calls: { slot: MapSlot; sha: string }[] = [];
  const outputs = new Map<string, Uint8Array>();
  const encode: OptimiseOptions['encode'] = async (image: RgbaImage, slot) => {
    const sha = imageSha256(image);
    calls.push({ slot, sha });
    const bytes = syntheticKtx2({
      ...SLOT_KTX[slot],
      width: image.width,
      height: image.height,
      salt: Number.parseInt(sha.slice(0, 2), 16),
    });
    outputs.set(`${slot}:${sha}`, bytes);
    return bytes;
  };
  return { calls, encode, outputs };
}

const textureOf = (bytes: Uint8Array) => `tex/${sha256Hex(bytes).slice(0, 16)}.ktx2`;

async function run(
  stageDir: string,
  outDir: string,
  overrides: Partial<OptimiseOptions> = {},
  encoder = recordingEncoder(),
) {
  const result = await optimise({
    stageDir,
    stem: 'fixture',
    outDir,
    pack: 'characters/fixture',
    target: 'test',
    checks,
    encode: encoder.encode,
    ...overrides,
  });
  return { result, ...encoder };
}

const readJson = async (outDir: string) =>
  JSON.parse(await readFile(path.join(outDir, 'characters/fixture.gltf'), 'utf8')) as GltfJson;

/** The accessors of a pack that no mesh, skin or animation sampler refers to. */
function unreferencedAccessors(json: GltfJson): number[] {
  const used = new Set<number>();
  for (const mesh of json.meshes ?? []) {
    for (const primitive of mesh.primitives) {
      for (const index of Object.values(primitive.attributes)) used.add(index);
      if (primitive.indices !== undefined) used.add(primitive.indices);
    }
  }
  for (const skin of json.skins ?? []) {
    if (skin.inverseBindMatrices !== undefined) used.add(skin.inverseBindMatrices);
  }
  const { animations } = json as unknown as {
    animations?: { samplers?: { input: number; output: number }[] }[];
  };
  for (const animation of animations ?? []) {
    for (const sampler of animation.samplers ?? []) {
      used.add(sampler.input);
      used.add(sampler.output);
    }
  }
  return (json.accessors ?? []).flatMap((_, index) => (used.has(index) ? [] : [index]));
}

describe('optimise: a good export', () => {
  it('calls the extra hook at the intermediate stage with no decoded document (L64)', async () => {
    await stage(at('stage'));
    const calls: unknown[][] = [];
    const { result } = await run(at('stage'), at('out'), {
      checks: {
        ...checks,
        extra: (...args: unknown[]) => {
          calls.push(args.slice(1));
          return [];
        },
      } as PackChecks,
    });
    expect(result.findings).toEqual([]);
    expect(calls).toEqual([[undefined, 'intermediate']]);
  });

  it('judges a decoded-pack gate at the tree check only (L64)', async () => {
    await stage(at('stage'));
    const gated: PackChecks = {
      ...checks,
      extra: (_json, decoded, stage) =>
        stage === 'intermediate' ? [] : [decoded ? 'pack gate failed' : 'pack gate: no pack'],
    };
    const { result } = await run(at('stage'), at('out'), { checks: gated });
    expect(result.findings).toEqual([]);
    const pack = await checkRuntimePack(result.gltf, diskReader(at('out')));
    await assembleTree({
      out: at('out'),
      tree: at('tree'),
      base: null,
      gltf: result.gltf,
      pack,
      record: result.record,
    });
    const checksFor = async (target: string) => (target === 'test' ? gated : undefined);
    expect((await checkRuntimeAssets(at('tree'), checksFor)).findings.join('\n')).toContain(
      'pack gate failed',
    );
  });

  it('writes a pack that passes every runtime check, and a tree the checker accepts', async () => {
    await stage(at('stage'));
    const { result, calls } = await run(at('stage'), at('out'));

    expect(result.findings).toEqual([]);
    expect(result.gltf).toBe('characters/fixture.gltf');
    expect(calls.map((call) => call.slot)).toEqual(['baseColor', 'normal', 'orm', 'tintMask']);

    const pack = await checkRuntimePack(result.gltf, diskReader(at('out')));
    expect(pack.findings).toEqual([]);
    expect(checkPackStructure(await readJson(at('out')), checks)).toEqual([]);

    const assembly = await assembleTree({
      out: at('out'),
      tree: at('tree'),
      base: null,
      gltf: result.gltf,
      pack,
      record: result.record,
    });
    const checksFor = async (target: string) => (target === 'test' ? checks : undefined);
    expect((await checkRuntimeAssets(at('tree'), checksFor)).findings).toEqual([]);
    expect(Object.keys(assembly.manifest.packs)).toEqual(['characters/fixture.gltf']);
  });

  it('writes the .gltf, one .bin and one texture per map, and nothing else', async () => {
    await stage(at('stage'));
    const { outputs } = await run(at('stage'), at('out'));
    const written = await snapshot(at('out'));
    expect(Object.keys(written)).toEqual(
      [
        'characters/fixture.bin',
        'characters/fixture.gltf',
        ...[...outputs.values()].map(textureOf),
      ].sort(),
    );
    expect(Object.keys(written)).toHaveLength(6);
  });

  it('names each texture after the hash of its encoded bytes and keeps them byte for byte', async () => {
    await stage(at('stage'));
    const { outputs } = await run(at('stage'), at('out'));
    const written = await snapshot(at('out'));
    for (const bytes of outputs.values()) expect(written[textureOf(bytes)]).toBe(sha256Hex(bytes));
  });

  it('binds every baked map to its slot', async () => {
    await stage(at('stage'));
    const { outputs } = await run(at('stage'), at('out'));
    const json = await readJson(at('out'));
    const material = json.materials?.[0];

    const uriOf = (index: number | undefined) => {
      const source = json.textures?.[index ?? -1]?.extensions?.KHR_texture_basisu?.source;
      return json.images?.[source ?? -1]?.uri;
    };
    const uriFor = (slot: MapSlot) =>
      `../${textureOf([...outputs.entries()].find(([key]) => key.startsWith(`${slot}:`))![1])}`;

    expect(material?.name).toBe('mat_body');
    expect({
      baseColor: uriOf(material?.pbrMetallicRoughness?.baseColorTexture?.index),
      normal: uriOf(material?.normalTexture?.index),
      occlusion: uriOf(material?.occlusionTexture?.index),
      metallicRoughness: uriOf(material?.pbrMetallicRoughness?.metallicRoughnessTexture?.index),
      tintMask: uriOf(material?.extensions?.STANSWORLD_tint_mask?.tintMaskTexture?.index),
    }).toEqual({
      baseColor: uriFor('baseColor'),
      normal: uriFor('normal'),
      occlusion: uriFor('orm'),
      metallicRoughness: uriFor('orm'),
      tintMask: uriFor('tintMask'),
    });
  });

  it('resets the factors of the export, which the baked maps already include', async () => {
    await stage(at('stage'));
    await run(at('stage'), at('out'));
    const material = JSON.parse(await readFile(at('out', 'characters/fixture.gltf'), 'utf8'))
      .materials[0];
    expect({
      baseColorFactor: material.pbrMetallicRoughness.baseColorFactor,
      metallicFactor: material.pbrMetallicRoughness.metallicFactor,
      roughnessFactor: material.pbrMetallicRoughness.roughnessFactor,
    }).toEqual({});
  });

  it('requires the texture and meshopt extensions, and leaves the tint mask optional', async () => {
    await stage(at('stage'));
    await run(at('stage'), at('out'));
    const json = await readJson(at('out'));
    expect(json.extensionsRequired).toEqual(
      expect.arrayContaining(['KHR_texture_basisu', 'EXT_meshopt_compression']),
    );
    expect(json.extensionsRequired).not.toContain('STANSWORLD_tint_mask');
    expect(json.extensionsUsed).toContain('STANSWORLD_tint_mask');
  });

  it('records the target, each texture with its source and statistics, and the density per node', async () => {
    await stage(at('stage'));
    const { result } = await run(at('stage'), at('out'));
    const { record } = result;
    expect(record.target).toBe('test');

    const sources = Object.fromEntries(
      Object.entries(MAPS).map(([file, bytes]) => [file, imageSha256(decodePng(bytes))]),
    );
    const byslot = Object.fromEntries(
      Object.values(record.textures).map((texture) => [texture.slot, texture]),
    );
    expect(Object.keys(record.textures)).toHaveLength(4);
    expect(byslot.baseColor).toEqual({
      slot: 'baseColor',
      sourceSha256: sources['maps/body_basecolor.png'],
      std: [80, 0, 0],
      coverage: [0.5, 0, 0],
    });
    expect(byslot.normal).toEqual({
      slot: 'normal',
      sourceSha256: sources['maps/body_normal.png'],
      std: [0, 32, 0],
      coverage: [1, 0.5, 1],
    });
    expect(byslot.orm).toEqual({
      slot: 'orm',
      sourceSha256: sources['maps/body_orm.png'],
      std: [0, 50, 0],
      coverage: [1, 0.5, 0],
    });
    expect(byslot.tintMask).toEqual({
      slot: 'tintMask',
      sourceSha256: sources['maps/body_mask.png'],
      std: [127.5, 127.5, 127.5],
      coverage: [0.5, 0.5, 0.5],
    });

    expect(record.density).toEqual(
      BANDS.map((band) => ({
        node: `body_${band}`,
        band,
        material: 'mat_body',
        pxPerMetre: 80,
        triangles: 2,
      })),
    );
  });

  it('writes the same bytes when it runs twice', async () => {
    await stage(at('stage'));
    await run(at('stage'), at('first'));
    await run(at('stage'), at('second'));
    const first = await snapshot(at('first'));
    expect(Object.keys(first)).toHaveLength(6);
    expect(await snapshot(at('second'))).toEqual(first);
  });

  it('rebuilds one skin per LOD band, with that band’s joints in contract order', async () => {
    await stage(at('stage'));
    await run(at('stage'), at('out'));
    const json = await readJson(at('out'));
    const names = (json.skins ?? []).map((skin) =>
      skin.joints.map((index) => json.nodes?.[index]?.name),
    );
    expect(names).toEqual([
      ['j00_root', 'j01_hips', 'j02_spine', 'j03_arm', 'j04_head'],
      ['j00_root', 'j01_hips', 'j02_spine', 'j04_head'],
      ['j00_root', 'j01_hips', 'j04_head'],
    ]);
  });

  it('writes a pack in a nested folder with texture paths relative to it', async () => {
    await stage(at('stage'));
    const { result } = await run(at('stage'), at('out'), { pack: 'characters/kit/fixture' });
    expect(result.findings).toEqual([]);
    expect(result.gltf).toBe('characters/kit/fixture.gltf');
    const pack = await checkRuntimePack(result.gltf, diskReader(at('out')));
    expect(pack.findings).toEqual([]);
    const json = JSON.parse(await readFile(at('out', 'characters/kit/fixture.gltf'), 'utf8'));
    for (const image of json.images)
      expect(image.uri).toMatch(/^\.\.\/\.\.\/tex\/[0-9a-f]{16}\.ktx2$/);
  });

  it('leaves no accessor that nothing refers to, although quantising clones the skin that meshes share', async () => {
    await stage(at('stage'), {
      doc: rigDocument({ material: 'mat_body', parts: ['body', 'hair'] }),
    });
    const { result } = await run(at('stage'), at('out'), { checks: twoPartChecks });
    expect(result.findings).toEqual([]);
    expect(unreferencedAccessors(await readJson(at('out')))).toEqual([]);
  });

  it('keeps a vertex attribute that no material uses, because the gates decide what a pack may carry', async () => {
    const doc = exportedDocument();
    const buffer = doc.getRoot().listBuffers()[0];
    for (const mesh of doc.getRoot().listMeshes()) {
      for (const primitive of mesh.listPrimitives()) {
        const unused = doc
          .createAccessor('uv1')
          .setType('VEC2')
          .setArray(new Float32Array(8))
          .setBuffer(buffer);
        primitive.setAttribute('TEXCOORD_1', unused);
      }
    }
    await stage(at('stage'), { doc });
    const { result } = await run(at('stage'), at('out'));
    expect(result.findings).toEqual([]);
    const json = await readJson(at('out'));
    const attributes = ['JOINTS_0', 'NORMAL', 'POSITION', 'TEXCOORD_0', 'TEXCOORD_1', 'WEIGHTS_0'];
    expect(
      json.meshes?.flatMap((mesh) => mesh.primitives.map((p) => Object.keys(p.attributes).sort())),
    ).toEqual([attributes, attributes, attributes]);
  });
});

/** The document with a second material on the LOD1 mesh, for tests of shared and unshared maps. */
function twoMaterialDocument(): Document {
  const doc = exportedDocument();
  const trim = doc.createMaterial('mat_trim');
  node(doc, 'body_lod1').getMesh()?.listPrimitives()[0].setMaterial(trim);
  return doc;
}

describe('optimise: maps and materials', () => {
  it('encodes a map that two materials share once, and binds it to both', async () => {
    await stage(at('stage'), {
      doc: twoMaterialDocument(),
      materials: { version: 1, materials: { mat_body: BODY, mat_trim: BODY } },
    });
    const { result, calls } = await run(at('stage'), at('out'));
    expect(result.findings).toEqual([]);
    expect(calls.map((call) => call.slot)).toEqual(['baseColor', 'normal', 'orm', 'tintMask']);
    expect(Object.keys(result.record.textures)).toHaveLength(4);
    const json = await readJson(at('out'));
    expect(json.materials?.map((material) => material.name)).toEqual(['mat_body', 'mat_trim']);
    expect(json.materials?.[1].normalTexture).toEqual(json.materials?.[0].normalTexture);
    expect(json.textures).toHaveLength(4);
    expect(Object.keys(await snapshot(at('out')))).toHaveLength(6);
  });

  it('encodes one file twice when two materials use it for different slots', async () => {
    await stage(at('stage'), {
      doc: twoMaterialDocument(),
      materials: {
        version: 1,
        materials: {
          mat_body: BODY,
          mat_trim: { ...BODY, orm: 'maps/body_basecolor.png', tintMask: undefined, tinted: false },
        },
      },
    });
    const { result, calls } = await run(at('stage'), at('out'));
    expect(result.findings).toEqual([]);
    expect(calls.map((call) => call.slot)).toEqual([
      'baseColor',
      'normal',
      'orm',
      'tintMask',
      'orm',
    ]);
    expect(calls[4].sha).toBe(calls[0].sha);
    expect(
      Object.values(result.record.textures)
        .map((texture) => texture.slot)
        .sort(),
    ).toEqual(['baseColor', 'normal', 'orm', 'orm', 'tintMask']);
  });

  it('sorts the density record by node name, then material name, whatever the export order', async () => {
    const doc = rigDocument({ material: 'mat_body', bands: ['lod2', 'lod1', 'lod0'] });
    const mesh = node(doc, 'body_lod0').getMesh();
    for (const name of ['mat_z', 'mat_a']) {
      mesh?.addPrimitive(mesh.listPrimitives()[0].clone().setMaterial(doc.createMaterial(name)));
    }
    await stage(at('stage'), {
      doc,
      materials: { version: 1, materials: { mat_body: BODY, mat_a: BODY, mat_z: BODY } },
    });
    const { result } = await run(at('stage'), at('out'));
    expect(result.findings).toEqual([]);
    expect(result.record.density.map((item) => `${item.node} ${item.material}`)).toEqual([
      'body_lod0 mat_a',
      'body_lod0 mat_body',
      'body_lod0 mat_z',
      'body_lod1 mat_body',
      'body_lod2 mat_body',
    ]);
  });

  it('binds the tint mask to tinted materials only', async () => {
    await stage(at('stage'), {
      doc: twoMaterialDocument(),
      materials: {
        version: 1,
        materials: { mat_body: BODY, mat_trim: { ...BODY, tintMask: undefined, tinted: false } },
      },
    });
    const { result } = await run(at('stage'), at('out'));
    expect(result.findings).toEqual([]);
    const json = await readJson(at('out'));
    expect(json.materials?.[0].extensions?.STANSWORLD_tint_mask?.tintMaskTexture).toBeDefined();
    expect(json.materials?.[1].extensions?.STANSWORLD_tint_mask).toBeUndefined();
  });

  it('leaves the mask of a material that is not tinted unbound, and the runtime check refuses that unused texture', async () => {
    await stage(at('stage'), {
      materials: { version: 1, materials: { mat_body: { ...BODY, tinted: false } } },
    });
    const { result, outputs } = await run(at('stage'), at('out'));
    expect(result.findings).toEqual([]);
    const json = await readJson(at('out'));
    expect(json.materials?.[0].extensions?.STANSWORLD_tint_mask).toBeUndefined();

    const pack = await checkRuntimePack(result.gltf, diskReader(at('out')));
    await assembleTree({
      out: at('out'),
      tree: at('tree'),
      base: null,
      gltf: result.gltf,
      pack,
      record: result.record,
    });
    const checksFor = async (target: string) => (target === 'test' ? checks : undefined);
    const mask = [...outputs.entries()].find(([key]) => key.startsWith('tintMask:'))![1];
    expect((await checkRuntimeAssets(at('tree'), checksFor)).findings).toContain(
      `characters/fixture.gltf: ${textureOf(mask)} is recorded as a tintMask map but the pack uses it as nothing`,
    );
  });
});

describe('optimise: texture coordinates', () => {
  /** Every quad gets a tiny u on its second vertex, whose quantised value shows the bits used. */
  async function decodedU(quantiseTexcoord?: number): Promise<number> {
    const doc = exportedDocument();
    for (const mesh of doc.getRoot().listMeshes()) {
      for (const primitive of mesh.listPrimitives()) {
        primitive
          .getAttribute('TEXCOORD_0')
          ?.setArray(new Float32Array([0, 0, 0.00137, 0, 0.00137, 0.00137, 0, 0.00137]));
      }
    }
    await stage(at('stage'), { doc });
    const { result } = await run(at('stage'), at('out'), {
      checks: { ...checks, density: [] },
      ...(quantiseTexcoord === undefined ? {} : { quantiseTexcoord }),
    });
    expect(result.findings).toEqual([]);
    const written = await (await createIO()).read(at('out', 'characters/fixture.gltf'));
    const uv = written.getRoot().listMeshes()[0].listPrimitives()[0].getAttribute('TEXCOORD_0');
    return uv?.getElement(1, [0, 0])[0] ?? Number.NaN;
  }

  it('quantises to 14 bits unless told otherwise, which keeps the detail of a 2K atlas', async () => {
    const error = Math.abs((await decodedU()) - 0.00137);
    expect(error).toBeGreaterThan(2e-5);
    expect(error).toBeLessThan(3.2e-5);
  });

  it('quantises to the number of bits it is given', async () => {
    const error = Math.abs((await decodedU(10)) - 0.00137);
    expect(error).toBeGreaterThan(3e-4);
    expect(error).toBeLessThan(5e-4);
  });
});

describe('optimise: what it refuses', () => {
  /** Run on a stage with one fault: the findings are exactly these and nothing reaches the output folder. */
  async function refused(
    options: Stage,
    findings: unknown[],
    overrides: Partial<OptimiseOptions> = {},
  ) {
    await stage(at('stage'), options);
    const { result, calls } = await run(at('stage'), at('out'), overrides);
    expect(result.findings).toEqual(findings);
    await expect(readdir(at('out'))).rejects.toMatchObject({ code: 'ENOENT' });
    return { result, calls };
  }

  const withMaps = (maps: Record<string, Uint8Array>) => ({ ...MAPS, ...maps });
  const withSpec = (spec: Record<string, unknown>): Stage => ({
    materials: { version: 1, materials: { mat_body: spec } },
  });

  it('a map that has no variation', async () => {
    const { calls } = await refused(
      { maps: withMaps({ 'maps/body_basecolor.png': png(() => [10, 20, 30]) }) },
      ['material "mat_body": baseColor map is blank (standard deviation 0, at least 2 required)'],
    );
    expect(calls).toEqual([]);
  });

  it('a blank map that two materials share, named once for each material', async () => {
    await refused(
      {
        doc: twoMaterialDocument(),
        materials: { version: 1, materials: { mat_body: BODY, mat_trim: BODY } },
        maps: withMaps({ 'maps/body_basecolor.png': png(() => [10, 20, 30]) }),
      },
      [
        'material "mat_body": baseColor map is blank (standard deviation 0, at least 2 required)',
        'material "mat_trim": baseColor map is blank (standard deviation 0, at least 2 required)',
      ],
    );
  });

  it('a tint mask with an empty channel', async () => {
    await refused(
      {
        maps: withMaps({
          'maps/body_mask.png': png((x, y) => [0, y < 8 ? 255 : 0, (x + y) % 2 ? 255 : 0]),
        }),
      },
      ['material "mat_body": tintMask channel R is empty (0.00% coverage, at least 0.5% required)'],
    );
  });

  it('a model material that the materials file does not list', async () => {
    await refused({ materials: { version: 1, materials: {} } }, [
      'material "mat_body" has no entry in fixture.materials.json',
    ]);
  });

  it('a listed material that the model does not have', async () => {
    await refused({ materials: { version: 1, materials: { mat_body: BODY, mat_extra: BODY } } }, [
      'fixture.materials.json lists "mat_extra", which the model does not have',
    ]);
  });

  it('a material without a normal map', async () => {
    await refused(withSpec({ ...BODY, normal: undefined }), [
      'material "mat_body" declares no normal map',
    ]);
  });

  it('a tinted material without a tint mask', async () => {
    await refused(withSpec({ ...BODY, tintMask: undefined }), [
      'material "mat_body" is tinted but declares no tintMask map',
    ]);
  });

  it('a map that is not a PNG', async () => {
    await refused(
      { maps: withMaps({ 'maps/body_normal.png': new TextEncoder().encode('not a png') }) },
      [
        expect.stringMatching(
          /^material "mat_body": the normal map "maps\/body_normal\.png" cannot be read \(.+\)$/,
        ),
      ],
    );
  });

  it('a map that is not there', async () => {
    const others = Object.fromEntries(
      Object.entries(MAPS).filter(([file]) => file !== 'maps/body_normal.png'),
    );
    await refused({ maps: others }, [
      expect.stringMatching(
        /^material "mat_body": the normal map "maps\/body_normal\.png" cannot be read \(ENOENT/,
      ),
    ]);
  });

  it.each(['../outside.png', '/etc/hosts', 'maps/../../outside.png'])(
    'a map path that leaves the stage folder: %s',
    async (file) => {
      await refused(withSpec({ ...BODY, normal: file }), [
        `material "mat_body": the normal map "${file}" cannot be read (path "${file}" leaves the stage folder)`,
      ]);
    },
  );

  it('a map that is a link, even to a good PNG outside the stage folder', async () => {
    await stage(at('stage'));
    await mkdir(at('outside'));
    await writeFile(at('outside', 'normal.png'), MAPS['maps/body_normal.png'] ?? new Uint8Array());
    await rm(at('stage', 'maps/body_normal.png'));
    await symlink(at('outside', 'normal.png'), at('stage', 'maps/body_normal.png'));

    const { result, calls } = await run(at('stage'), at('out'));

    expect(result.findings).toEqual([
      'material "mat_body": the normal map "maps/body_normal.png" cannot be read ' +
        '(path "maps/body_normal.png" is a link; it must be a regular file)',
    ]);
    expect(calls).toEqual([]);
    await expect(readdir(at('out'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a maps folder that is a link to a folder outside the stage, named once for every map', async () => {
    await stage(at('stage'));
    await rm(at('stage', 'maps'), { recursive: true });
    await mkdir(at('outside'));
    for (const [file, bytes] of Object.entries(MAPS))
      await writeFile(at('outside', path.basename(file)), bytes);
    await symlink(at('outside'), at('stage', 'maps'));

    const { result, calls } = await run(at('stage'), at('out'));

    expect(result.findings).toEqual(
      [
        ['baseColor', 'maps/body_basecolor.png'],
        ['normal', 'maps/body_normal.png'],
        ['orm', 'maps/body_orm.png'],
        ['tintMask', 'maps/body_mask.png'],
      ].map(
        ([slot, file]) =>
          `material "mat_body": the ${slot} map "${file}" cannot be read ` +
          `(path "${file}" leaves the stage folder through a link)`,
      ),
    );
    expect(calls).toEqual([]);
    await expect(readdir(at('out'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['fixture.glb', 'fixture.materials.json'])(
    'a %s that is a link, even to a good copy outside the stage folder',
    async (name) => {
      await stage(at('stage'));
      await mkdir(at('outside'));
      await copyFile(at('stage', name), at('outside', name));
      await rm(at('stage', name));
      await symlink(at('outside', name), at('stage', name));

      await expect(run(at('stage'), at('out'))).rejects.toThrow(
        new MaterialsError(`path "${name}" is a link; it must be a regular file`),
      );
      await expect(readdir(at('out'))).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('reads a stage folder that is itself reached through a link (false-positive control)', async () => {
    await stage(at('real'));
    await symlink(at('real'), at('via'));

    const { result } = await run(at('via'), at('out'));

    expect(result.findings).toEqual([]);
    expect(await readdir(at('out'))).toContain('characters');
  });

  it('a texel density below the minimum of the target', async () => {
    await refused(
      {},
      ['"body_lod0" material "mat_body": 80 px/m is below the 100 px/m minimum for lod0'],
      { checks: { ...checks, density: [{ material: /^mat_body$/, min: { lod0: 100 } }] } },
    );
  });

  it('a density rule for a band that no primitive is in, instead of passing without a measurement', async () => {
    await refused(
      {},
      [
        'no texel density was measured for materials matching /^mat_body$/ in lodH ' +
          '(the minimum is 50 px/m)',
      ],
      { checks: { ...checks, density: [{ material: /^mat_body$/, min: { lod0: 50, lodH: 50 } }] } },
    );
  });

  it('a primitive without a material, which no map or density gate would see', async () => {
    const doc = exportedDocument();
    const lod1 = doc
      .getRoot()
      .listMeshes()
      .find((mesh) => mesh.getName() === 'body_lod1');
    lod1?.listPrimitives()[0].setMaterial(null);
    await refused({ doc }, ['mesh "body_lod1" primitive 0 has no material']);
  });

  it('weights that do not add up to one', async () => {
    const doc = rigDocument({
      material: 'mat_body',
      vertices: {
        lod0: [[['j00_root', 1]], [['j02_spine', 0.5]], [['j04_head', 1]], [['j03_arm', 1]]],
      },
    });
    await refused({ doc }, [
      'mesh "body_lod0": 1 of 4 vertices have weights that do not sum to 1 (off by up to 0.500)',
    ]);
  });

  it('a weight on a joint that the LOD band does not keep', async () => {
    const doc = rigDocument({
      material: 'mat_body',
      vertices: {
        lod1: [[['j00_root', 1]], [['j02_spine', 1]], [['j04_head', 1]], [['j03_arm', 1]]],
      },
    });
    await refused({ doc }, ['"body_lod1": weight on joint "j03_arm", which lod1 does not keep']);
  });

  it('a catalog node that is missing from the model', async () => {
    await refused({}, ['catalog node "hat" is missing under Parts'], {
      checks: { ...checks, parts: { ...checks.parts, required: ['body', 'hat'] } },
    });
  });

  it('every problem at once, in the order the gates run', async () => {
    const doc = rigDocument({
      material: 'mat_body',
      vertices: {
        lod0: [[['j00_root', 1]], [['j02_spine', 0.5]], [['j04_head', 1]], [['j03_arm', 1]]],
      },
    });
    await refused(
      {
        doc,
        ...withSpec({ ...BODY, normal: undefined }),
        maps: withMaps({ 'maps/body_basecolor.png': png(() => [10, 20, 30]) }),
      },
      [
        'material "mat_body" declares no normal map',
        'material "mat_body": baseColor map is blank (standard deviation 0, at least 2 required)',
        'mesh "body_lod0": 1 of 4 vertices have weights that do not sum to 1 (off by up to 0.500)',
        '"body_lod0" material "mat_body": 80 px/m is below the 100 px/m minimum for lod0',
        'catalog node "hat" is missing under Parts',
      ],
      {
        checks: {
          ...checks,
          parts: { ...checks.parts, required: ['body', 'hat'] },
          density: [{ material: /^mat_body$/, min: { lod0: 100 } }],
        },
      },
    );
  });

  it('a compressed pack that decodes to other vertices than it had, after the maps were encoded', async () => {
    const doc = exportedDocument();
    node(doc, 'body_lod0')
      .getMesh()
      ?.listPrimitives()[0]
      .getIndices()
      ?.setArray(new Uint16Array([0, 1, 2]));
    const { calls } = await refused({ doc }, [
      'the compressed pack decodes to 11 vertices, expected 12',
    ]);
    expect(calls).toHaveLength(4);
  });

  it('a model material named like an inherited property is reported as not listed', async () => {
    await refused({ doc: rigDocument({ material: 'toString' }) }, [
      'material "toString" has no entry in fixture.materials.json',
      'fixture.materials.json lists "mat_body", which the model does not have',
    ]);
  });

  it('a material named __proto__ is checked like any other', async () => {
    await refused(
      {
        doc: rigDocument({ material: '__proto__' }),
        materials: `{"version":1,"materials":{"__proto__":{"baseColor":"maps/body_basecolor.png"}}}`,
      },
      ['material "__proto__" declares no normal map', 'material "__proto__" declares no orm map'],
    );
  });

  it('a materials file that is not one', async () => {
    await stage(at('stage'), { materials: '{"version": 2}' });
    await expect(run(at('stage'), at('out'))).rejects.toThrow(MaterialsError);
    await expect(readdir(at('out'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a pack path that leaves the output folder, before anything is created outside it', async () => {
    await stage(at('stage'));
    await expect(run(at('stage'), at('out'), { pack: '../escape/fixture' })).rejects.toThrow(
      'path "../escape/fixture.gltf" leaves the stage folder',
    );
    await expect(readdir(at('escape'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a buffer name that leaves the output folder, before anything is written', async () => {
    await stage(at('a', 'b'));
    await expect(run(at('a', 'b'), at('out'), { stem: '../../a/b/fixture' })).rejects.toThrow(
      'path "../a/b/fixture.bin" leaves the stage folder',
    );
    await expect(readdir(at('out'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(at('a', 'b'))).not.toContain('fixture.bin');
  });

  it('a model that is not there', async () => {
    await stage(at('stage'));
    await rm(at('stage', 'fixture.glb'));
    await expect(run(at('stage'), at('out'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('compareTriangles', () => {
  /** A glTF with one mesh per count, each a single triangle list of that many triangles. */
  const gltf = (nodes: GltfJson['nodes'], counts: number[]): GltfJson => ({
    nodes,
    accessors: counts.map((triangles) => ({ count: triangles * 3 })),
    meshes: counts.map((_, index) => ({
      primitives: [{ attributes: { POSITION: index }, indices: index }],
    })),
  });

  it('finds nothing when every named node keeps its triangles', () => {
    const before = gltf(
      [
        { name: 'a', mesh: 0 },
        { name: 'b', mesh: 1 },
      ],
      [2, 5],
    );
    expect(compareTriangles(before, before)).toEqual([]);
  });

  it('matches nodes by name, not by position', () => {
    const before = gltf(
      [
        { name: 'a', mesh: 0 },
        { name: 'b', mesh: 1 },
      ],
      [2, 5],
    );
    const after = gltf(
      [
        { name: 'b', mesh: 0 },
        { name: 'a', mesh: 1 },
      ],
      [5, 2],
    );
    expect(compareTriangles(before, after)).toEqual([]);
  });

  it('names a node that lost or gained triangles, in node order', () => {
    const before = gltf(
      [
        { name: 'a', mesh: 0 },
        { name: 'b', mesh: 1 },
        { name: 'c', mesh: 2 },
      ],
      [2, 5, 3],
    );
    const after = gltf(
      [
        { name: 'a', mesh: 0 },
        { name: 'b', mesh: 1 },
        { name: 'c', mesh: 2 },
      ],
      [1, 5, 4],
    );
    expect(compareTriangles(before, after)).toEqual([
      '"a": 2 triangles before compression, 1 after',
      '"c": 3 triangles before compression, 4 after',
    ]);
  });

  it('counts a node that has gone, or has lost its mesh, as zero triangles', () => {
    const before = gltf(
      [
        { name: 'a', mesh: 0 },
        { name: 'b', mesh: 1 },
      ],
      [2, 5],
    );
    const after = gltf([{ name: 'b', mesh: 0 }], [5]);
    expect(compareTriangles(before, after)).toEqual([
      '"a": 2 triangles before compression, 0 after',
    ]);
    expect(compareTriangles(before, gltf([{ name: 'a' }, { name: 'b', mesh: 0 }], [5]))).toEqual([
      '"a": 2 triangles before compression, 0 after',
    ]);
  });

  it('ignores nodes that have no mesh or no name', () => {
    const before = gltf([{ name: 'a' }, { mesh: 0 }], [2]);
    const after = gltf([{ name: 'a', mesh: 0 }], [3]);
    expect(compareTriangles(before, after)).toEqual([]);
  });
});

describe('verifyCompression', () => {
  async function written() {
    const io = await createIO();
    const doc = exportedDocument();
    // A KTX2 texture is what makes reading rewrite the JSON it is handed: it adds `source`.
    doc.createExtension(KHRTextureBasisu).setRequired(true);
    const texture = doc
      .createTexture('base')
      .setImage(syntheticKtx2({ ...SLOT_KTX.baseColor, width: 16, height: 16, salt: 1 }))
      .setMimeType('image/ktx2')
      .setURI('tex/0123456789abcdef.ktx2');
    doc.getRoot().listMaterials()[0].setBaseColorTexture(texture);
    const pack = await io.writeJSON(doc);
    return { io, doc, pack, before: structuredClone(pack.json) as unknown as GltfJson };
  }

  it('finds nothing when the pack decodes to the vertices and triangles it had', async () => {
    const { io, doc, pack, before } = await written();
    expect(vertexTotal(doc)).toBe(12);
    expect(await verifyCompression(io, pack, before, 12)).toEqual([]);
  });

  it('names a vertex count that differs', async () => {
    const { io, pack, before } = await written();
    expect(await verifyCompression(io, pack, before, 13)).toEqual([
      'the compressed pack decodes to 12 vertices, expected 13',
    ]);
  });

  it('names a node whose triangles changed', async () => {
    const { io, pack, before } = await written();
    const json = structuredClone(pack.json) as unknown as GltfJson;
    const mesh = json.nodes?.find((candidate) => candidate.name === 'body_lod0')?.mesh ?? -1;
    const indices = json.meshes?.[mesh].primitives[0].indices ?? -1;
    json.accessors![indices].count = 3;
    const tampered = { json: json as unknown as typeof pack.json, resources: pack.resources };
    expect(await verifyCompression(io, tampered, before, 12)).toEqual([
      '"body_lod0": 2 triangles before compression, 1 after',
    ]);
  });

  it('reports both findings together, vertices first', async () => {
    const { io, pack, before } = await written();
    const json = structuredClone(pack.json) as unknown as GltfJson;
    const mesh = json.nodes?.find((candidate) => candidate.name === 'body_lod2')?.mesh ?? -1;
    json.accessors![json.meshes?.[mesh].primitives[0].indices ?? -1].count = 0;
    const tampered = { json: json as unknown as typeof pack.json, resources: pack.resources };
    expect(await verifyCompression(io, tampered, before, 11)).toEqual([
      'the compressed pack decodes to 12 vertices, expected 11',
      '"body_lod2": 2 triangles before compression, 0 after',
    ]);
  });

  it('leaves the JSON it was given as it was, because reading rewrites what it is handed', async () => {
    const { io, pack } = await written();
    const copy = structuredClone(pack.json);
    const probe = structuredClone(pack.json);
    await io.readJSON({ json: probe, resources: pack.resources });
    expect(probe).not.toEqual(copy);

    await verifyCompression(io, pack, copy as unknown as GltfJson, 12);
    expect(pack.json).toEqual(copy);
  });

  it('fails when a file the JSON refers to is missing', async () => {
    const { io, pack, before } = await written();
    await expect(
      verifyCompression(io, { json: pack.json, resources: {} }, before, 12),
    ).rejects.toThrow();
  });
});
