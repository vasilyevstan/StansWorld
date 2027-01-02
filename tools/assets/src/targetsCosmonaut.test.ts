import { describe, expect, it, vi } from 'vitest';
import { checkParts } from './gates/parts';
import type { GltfJson } from './gltfJson';
import { characterJson } from './testing';
import { poseGateDocument as clipDocument } from './poseGateTesting';
import type { Document } from '@gltf-transform/core';
import { TARGETS } from './targets';

const { parts, composition, bands } = TARGETS.cosmonaut.checks;
const extra = TARGETS.cosmonaut.checks.extra!;
const REGIONS = 7;

/** A synthetic cosmonaut pack: every part in every band, a 7-region body, the three named materials. */
function cosmonautPack(): GltfJson {
  const specs = parts.required.map((node) => ({
    node,
    details: [...(parts.detail?.[node] ?? [])],
  }));
  const json = characterJson(specs, bands, 100, parts.detailBands);
  const accessors = json.accessors!;
  const add = (min: number[], max: number[], count = 30) =>
    accessors.push({ count, min, max } as never) - 1;
  const primitive = (min: number[], max: number[], material: number) => ({
    attributes: { POSITION: add(min, max) },
    indices: add([0], [1]),
    material,
  });
  json.nodes!.forEach((node) => {
    if (node.mesh === undefined) return;
    const name = node.name!;
    if (/^body_/.test(name)) {
      json.meshes![node.mesh].primitives = Array.from({ length: REGIONS }, (_, r) =>
        primitive([-1, 1.2 - (r + 1) * 0.17, 0], [1, 1.2 - r * 0.17, 1], 0),
      );
    } else if (/^headwear_01_cosmonaut_dome/.test(name)) {
      json.meshes![node.mesh].primitives = [primitive([-1, 1.0, 0], [1, 1.262, 1], 2)];
    } else {
      const hair = /^hair_03_short_(lod|__)/.test(name) || name.startsWith('hair_03_short__');
      json.meshes![node.mesh].primitives = [primitive([-1, 0.2, 0], [1, 1.0, 1], hair ? 1 : 0)];
    }
  });
  (json as { materials?: unknown[] }).materials = [
    { name: 'cosmo_atlas', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } },
    { name: 'cosmo_hair', alphaMode: 'MASK', alphaCutoff: 0.5 },
    { name: 'cosmo_glass', alphaMode: 'BLEND' },
  ];
  json.textures = [{ source: 0 }];
  return json;
}
const nodeNamed = (json: GltfJson, name: string) => json.nodes!.find((n) => n.name === name)!;
const materialsOf = (json: GltfJson) =>
  (json as { materials: { alphaMode?: string; name: string }[] }).materials;

// Every `extra` call on the fixture pack now includes the eye gate (about 5 s), so a test makes a few calls.
vi.setConfig({ testTimeout: 60_000 });

describe('the cosmonaut target wires its own gates', () => {
  it('is not promoted, so CI never builds a cosmonaut pack (these tests are its only pin)', () => {
    expect(TARGETS.cosmonaut.promote).toBe(false);
  });

  it('accepts a well-formed synthetic pack', () => {
    const json = cosmonautPack();
    expect(extra(json, clipDocument())).toEqual([]);
    expect(checkParts(json, parts)).toEqual([]);
  });

  it('runs the body region gate (MW1)', () => {
    const json = cosmonautPack();
    const body = json.meshes![nodeNamed(json, 'body_lodH').mesh!].primitives;
    [body[0], body[1]] = [body[1], body[0]];
    expect(extra(json, clipDocument())).toEqual([
      '"body_lodH" region "torso" is not below "head": the regions are out of catalog order',
    ]);
  });

  it('runs the submission class gate with the three named roles (MW2)', () => {
    const fourth = cosmonautPack();
    materialsOf(fourth).push({ name: 'cosmo_extra', alphaMode: 'MASK' });
    fourth.meshes![nodeNamed(fourth, 'hair_03_short_lodH').mesh!].primitives[0].material = 3;
    expect(extra(fourth, clipDocument()).join('\n')).toContain(
      'lodH: material "cosmo_extra" is not one of the atlas, hair and glass materials',
    );
    const swapped = cosmonautPack();
    [materialsOf(swapped)[0].alphaMode, materialsOf(swapped)[2].alphaMode] = ['BLEND', undefined];
    expect(extra(swapped, clipDocument()).join('\n')).toContain(
      '"cosmo_atlas" is BLEND, expected OPAQUE',
    );
  });

  it('runs the height gate against the recorded total (MW3, MW4)', () => {
    const tall = cosmonautPack();
    const dome = nodeNamed(tall, 'headwear_01_cosmonaut_dome_lodH');
    (
      tall.accessors![tall.meshes![dome.mesh!].primitives[0].attributes.POSITION] as never as {
        max: number[];
      }
    ).max[1] = 1.6;
    expect(extra(tall, clipDocument())).toEqual([
      'lodH: the bare body is 0.945 m of a 1.262 m composition, expected 1.2 m +/- 0.05',
    ]);
  });

  it('runs the lod0 hair lock ceiling (MW9): the lower lock rows that hung free are not back', () => {
    const json = cosmonautPack();
    const hair = nodeNamed(json, 'hair_03_short_lod0');
    const primitive = json.meshes![hair.mesh!].primitives[0];
    json.accessors![primitive.indices!].count = 740 * 3;
    expect(extra(json, clipDocument())).toEqual([]);
    json.accessors![primitive.indices!].count = 820 * 3;
    expect(extra(json, clipDocument())).toEqual([
      'lod0: the main hair mesh has 820 triangles, over the 740 the lock rows allow (the 7fbb69c lower lock rows made 820)',
    ]);
  });

  it('fails closed when the pose gates get no decoded pack (GT2)', () => {
    expect(extra(cosmonautPack())).toEqual(['the pose gates need the decoded pack']);
    expect(extra(cosmonautPack(), undefined, 'pack')).toEqual([
      'the pose gates need the decoded pack',
    ]);
  });

  it('runs no pose gate at the intermediate stage, and still runs the M1c-1 gates (L64)', () => {
    expect(extra(cosmonautPack(), undefined, 'intermediate')).toEqual([]);
    const tall = cosmonautPack();
    const dome = nodeNamed(tall, 'headwear_01_cosmonaut_dome_lodH');
    (
      tall.accessors![tall.meshes![dome.mesh!].primitives[0].attributes.POSITION] as never as {
        max: number[];
      }
    ).max[1] = 1.6;
    expect(extra(tall, undefined, 'intermediate')).toEqual([
      'lodH: the bare body is 0.945 m of a 1.262 m composition, expected 1.2 m +/- 0.05',
    ]);
  });

  it('runs the clip structure gate on the decoded pack (gate 1)', () => {
    const json = cosmonautPack();
    const decoded = clipDocument();
    const [clip] = decoded.getRoot().listAnimations();
    clip.setName('walk');
    expect(extra(json, decoded)).toEqual([
      'the pack has 0 clips named "idle", expected 1',
      'the pack has a clip "walk", which is not one of the four',
    ]);
  });

  it('pins the bands, the detail bands, the catalog detail lists and the density floors (MW5-MW8)', () => {
    expect(bands).toEqual(['lodH', 'lod0', 'lod1', 'lod2']);
    expect(parts.detailBands).toEqual(['lodH', 'lod0']);
    expect(parts.detail?.top_01_cosmonaut_suit?.length).toBeGreaterThan(0);
    expect(parts.detail?.body).toContain('eyes');
    expect(composition).not.toContain('hair_03_short_cropped');
    const atlas = TARGETS.cosmonaut.checks.density.find((rule) =>
      rule.material.test('cosmo_atlas'),
    )!;
    expect(atlas.min.lodH).toBe(768);
  });

  // Only assets:verify re-derives the E1 fixture and CI never runs it, so this flag is its one guard.
  it('asks assets:verify to re-derive the E1 pose fixture', () => {
    expect(TARGETS.cosmonaut.verifiesPoseFixture).toBe(true);
    expect(TARGETS.cosmonaut.verifiesPoseOracle).toBe(true);
    expect(TARGETS.cosmonaut.verifiesBand).toBe(true);
    expect(TARGETS.fixture.verifiesBand).toBeUndefined();
    expect(TARGETS.fixture.verifiesPoseOracle).toBeUndefined();
    expect(TARGETS.cosmonaut.checksClipFidelity).toBe(true);
    expect(TARGETS.fixture.verifiesPoseFixture).toBeUndefined();
  });

  describe('the pose motion gates run on the decoded pack (gates 2, 3, 4 and 9)', () => {
    const track = (doc: Document, clip: string, node: string, path: string) => {
      const animation = doc
        .getRoot()
        .listAnimations()
        .find((a) => a.getName() === clip)!;
      const channel = animation
        .listChannels()
        .find((c) => c.getTargetNode()!.getName() === node && c.getTargetPath() === path)!;
      return channel.getSampler()!.getOutput()!;
    };
    const edit = (
      doc: Document,
      clip: string,
      node: string,
      path: string,
      change: (v: Float32Array) => void,
    ) => {
      const accessor = track(doc, clip, node, path);
      const values = Float32Array.from(accessor.getArray()!);
      change(values);
      accessor.setArray(values);
    };
    const gate = (n: number, doc: Document) =>
      extra(cosmonautPack(), doc).filter((finding) => finding.startsWith(`gate ${n}:`));

    it('passes the base pack', () => {
      expect(extra(cosmonautPack(), clipDocument())).toEqual([]);
    });

    it('gate 4: a body hovering 20 mm above the floor in sleep', () => {
      const doc = clipDocument();
      edit(doc, 'sleep', 'j01_pelvis', 'translation', (v) =>
        v.forEach((_, i) => i % 3 === 1 && (v[i] += 0.02)),
      );
      expect(gate(4, doc).length).toBeGreaterThan(0);
      expect(gate(4, clipDocument())).toEqual([]);
    });

    it('gate 9: a sleeper standing up', () => {
      const doc = clipDocument();
      edit(doc, 'sleep', 'j01_pelvis', 'rotation', (v) =>
        v.forEach((_, i) => (v[i] = i % 4 === 3 ? 1 : 0)),
      );
      expect(gate(9, doc).length).toBeGreaterThan(0);
      expect(gate(9, clipDocument())).toEqual([]);
    });

    it('gate 6: closed lids, the blink and the eye meshes are judged on the decoded pack (L62, L67)', () => {
      const still = (joints: string[], clip: string) => (doc: Document) =>
        joints.forEach((joint) =>
          edit(doc, clip, joint, 'rotation', (v) =>
            v.forEach((_, i) => (v[i] = i % 4 === 3 ? 1 : 0)),
          ),
        );
      const lids = ['j22_lid_up_l', 'j23_lid_lo_l', 'j24_lid_up_r', 'j25_lid_lo_r'];
      const sleeping = clipDocument();
      still(lids, 'sleep')(sleeping);
      expect(gate(6, sleeping).join('\n')).toContain('gate 6: closed, sleep');
      const staring = clipDocument();
      still(lids, 'idle')(staring);
      expect(gate(6, staring).join('\n')).toContain('gate 6: blink');
      const blind = clipDocument();
      blind
        .getRoot()
        .listNodes()
        .find((n) => n.getName() === 'body__eyes_lod0')!
        .setName('body__eyes_gone');
      expect(gate(6, blind).join('\n')).toContain('eye mesh');
      expect(gate(6, clipDocument())).toEqual([]);
    }, 60_000);

    it('gate 2: a sleep loop that does not close', () => {
      const doc = clipDocument();
      edit(doc, 'sleep', 'j02_spine1', 'rotation', (v) => {
        const half = (2 * Math.PI) / 180 / 2;
        v.set([Math.sin(half), 0, 0, Math.cos(half)], v.length - 4);
      });
      expect(gate(2, doc).join('\n')).toContain('seam sleep loop');
      expect(gate(2, clipDocument())).toEqual([]);
    });

    it('gate 6: a lod1 eye that lost its lower lid joint', () => {
      const doc = clipDocument();
      const lids = doc
        .getRoot()
        .listNodes()
        .find((n) => n.getName() === 'plate_lod1')!;
      const primitive = lids.getMesh()!.listPrimitives()[0];
      const joints = primitive.getAttribute('JOINTS_0')!;
      const lower = doc
        .getRoot()
        .listSkins()[0]
        .listJoints()
        .findIndex((j) => j.getName() === 'j23_lid_lo_l');
      joints.setArray(Uint16Array.from(joints.getArray()!, (j) => (j === lower ? 0 : j)));
      expect(gate(6, doc).join('\n')).toContain('0 on j23_lid_lo_l');
      expect(gate(6, clipDocument())).toEqual([]);
    });

    it('gate 7: a lod1 body that is not skinned like its lod0', () => {
      const doc = clipDocument();
      const body = doc
        .getRoot()
        .listMeshes()
        .find((m) => m.getName() === 'plate_lod1')!;
      const primitive = body.listPrimitives()[0];
      const joints = primitive.getAttribute('JOINTS_0')!;
      const weights = primitive.getAttribute('WEIGHTS_0')!;
      joints.setArray(new Uint16Array(joints.getArray()!.length));
      weights.setArray(Float32Array.from(weights.getArray()!, (_, i) => (i % 4 === 0 ? 1 : 0)));
      expect(gate(7, doc).join('\n')).toContain('lod1 p95');
      expect(gate(7, clipDocument())).toEqual([]);
    });

    it('gate 7: a lod2 mesh with no lod0 twin is a finding', () => {
      const doc = clipDocument();
      const node = doc
        .getRoot()
        .listNodes()
        .find((n) => n.getName() === 'plate_lod2')!;
      node.setName('hat_lod2');
      expect(gate(7, doc).join('\n')).toContain('hat_lod2');
    });

    it('gate 3: a sleeper that breathes as deep as the idle', () => {
      const doc = clipDocument();
      edit(doc, 'sleep', 'j02_spine1', 'rotation', (v) => {
        for (let i = 0; i < v.length; i += 4) v[i] *= 2;
      });
      expect(gate(3, doc).join('\n')).toContain('of idle');
      expect(gate(3, clipDocument())).toEqual([]);
    });

    describe('liars of the gate 4, 9 and 2 rulings (GA4 to GA6), one edit each on the base pack', () => {
      type Q = [number, number, number, number];
      const about = (axis: 'x' | 'y' | 'z', degrees: number): Q => {
        const s = Math.sin((degrees * Math.PI) / 360);
        const c = Math.cos((degrees * Math.PI) / 360);
        return axis === 'x' ? [s, 0, 0, c] : axis === 'y' ? [0, s, 0, c] : [0, 0, s, c];
      };
      const mul = (a: Q, b: Q): Q => [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
      ];
      const lie = (q: Q) => (doc: Document) =>
        edit(doc, 'sleep', 'j01_pelvis', 'rotation', (v) => {
          for (let i = 0; i < v.length; i += 4) v.set(q, i);
        });
      const shift =
        (clip: string, axis: 0 | 1 | 2, metres: number, keys?: number[]) => (doc: Document) =>
          edit(doc, clip, 'j01_pelvis', 'translation', (v) => {
            for (let i = axis; i < v.length; i += 3) {
              if (!keys || keys.includes(i / 3)) v[i] += metres;
            }
          });
      const base = about('z', -90);
      const findings = (n: number, liar: (doc: Document) => void): string => {
        const doc = clipDocument();
        liar(doc);
        return gate(n, doc).join('\n');
      };

      // Each pose keeps every other gate 9 condition true, so only its own measure can fail; one call each keeps every test short.
      it('gate 9: the right side down fails the arm fraction', () => {
        expect(findings(9, lie(mul(about('x', 180), base)))).toContain('arm fraction');
      });

      it('gate 9: the head toward -X fails the head direction only', () => {
        const headMinusX = findings(9, lie(mul(about('y', 180), base)));
        expect(headMinusX).toContain('from +X');
        expect(headMinusX).not.toContain('arm fraction');
      });

      it('gate 9: the head below the pelvis fails the spine, not the arm fraction', () => {
        const headBelow = findings(9, lie(about('z', -120)));
        expect(headBelow).toContain('from horizontal');
        expect(headBelow).not.toContain('arm fraction');
      });

      it.each([
        ['supine', 90],
        ['prone', -90],
      ] as const)('gate 9: %s fails the arm fraction', (_, degrees) => {
        expect(findings(9, lie(mul(about('x', degrees), base)))).toContain('arm fraction');
      });

      it('gate 9: the reference lying pose passes', () => {
        expect(findings(9, lie(base))).toBe('');
      });

      it('gate 4: get_up and lie_down hovering like sleep does', () => {
        expect(findings(4, shift('get_up', 1, 0.02))).toContain('get_up frame');
        expect(findings(4, shift('lie_down', 1, 0.02))).toContain('lie_down frame');
      });

      it('gate 4: the idle pelvis 25 mm off in x, and in z', () => {
        expect(findings(4, shift('idle', 0, 0.025))).toContain('idle frame');
        expect(findings(4, shift('idle', 2, 0.025))).toContain('idle frame');
        expect(findings(4, shift('idle', 0, 0.019))).toBe('');
      });

      it('gate 4: a cutout below the floor is a visible finding, not an opaque one', () => {
        const doc = clipDocument();
        const mesh = doc
          .getRoot()
          .listMeshes()
          .find((m) => m.getName() === 'dome_lod0')!;
        const primitive = mesh.listPrimitives()[0];
        primitive.getMaterial()!.setAlphaMode('MASK');
        const position = primitive.getAttribute('POSITION')!;
        const values = Float32Array.from(position.getArray()!);
        for (let i = 0; i < values.length; i += 3) values[i] += 0.1;
        position.setArray(values);
        const out = gate(4, doc).join('\n');
        expect(out).toContain('lowest visible');
        expect(out).not.toContain('lowest opaque');
      });

      it('gate 4: a lod1 or lod2 mesh below the floor is not judged', () => {
        const doc = clipDocument();
        // Lowering is in x because the lying pose turns x into height; the plates stay small so gate 7 stays cheap.
        for (const name of ['plate_lod1', 'plate_lod2']) {
          const mesh = doc
            .getRoot()
            .listMeshes()
            .find((m) => m.getName() === name)!;
          const position = mesh.listPrimitives()[0].getAttribute('POSITION')!;
          position.setArray(
            Float32Array.from(position.getArray()!, (v, i) => (i % 3 === 0 ? v + 0.1 : v)),
          );
        }
        expect(gate(4, doc)).toEqual([]);
      }, 30_000);

      it('gate 2: a get_up that does not end where idle begins', () => {
        const last = 45;
        const out = findings(2, shift('get_up', 0, 0.01, [last]));
        expect(out).toContain('get_up end to idle frame 0');
      });

      it('gate 2: an any-phase join that is bad only at a later frame of the from-clip', () => {
        const body = findings(2, shift('idle', 0, 0.06, [10]));
        expect(body).toContain('join idle to lie_down frame 0');
        expect(body).not.toContain('seam idle loop');
      });

      it('gate 2: a lid-only edit of the same size does not fail the join', () => {
        const doc = clipDocument();
        // Lid vertices sit 0.5 m from their joint in both bands, so a 10 degree turn moves them about 87 mm.
        for (const name of ['body__eyelids_lod0']) {
          const position = doc
            .getRoot()
            .listMeshes()
            .find((m) => m.getName() === name)!
            .listPrimitives()[0]
            .getAttribute('POSITION')!;
          position.setArray(
            Float32Array.from(position.getArray()!, (v, i) => (i % 3 === 1 ? v + 0.5 : v)),
          );
        }
        // The idle key after the blink (frame 72) turns the lid 10 degrees instead of resting.
        edit(doc, 'idle', 'j22_lid_up_l', 'rotation', (v) => {
          const half = (10 * Math.PI) / 360;
          v.set([Math.sin(half), 0, 0, Math.cos(half)], 3 * 4);
        });
        // Every gate but the eye gate (the moved lids are no longer in front of the eyes), so a finding of
        // gate 1 that stops the motion gates cannot pass this test vacuously.
        expect(extra(cosmonautPack(), doc).filter((f) => !f.startsWith('gate 6:'))).toEqual([]);
        expect(gate(6, doc).length).toBeGreaterThan(0);
      });
    });
  });
});
