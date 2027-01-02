import type { Document } from '@gltf-transform/core';
import { describe, expect, it } from 'vitest';
import { readDecodedPack } from '../decodedPack';
import { clipDocument } from '../poseTesting';
import { CLIP_DURATIONS, QUATERNION_UNIT_TOLERANCE, checkClipStructure } from './clips';

const findings = (doc: Document) => checkClipStructure(readDecodedPack(doc));
const clip = (doc: Document, name: string) =>
  doc
    .getRoot()
    .listAnimations()
    .find((animation) => animation.getName() === name)!;
const track = (doc: Document, name: string, path: string) =>
  clip(doc, name)
    .listChannels()
    .find((channel) => channel.getTargetPath() === path)!;

describe('gate 1: the clip set and its structure', () => {
  it('accepts the control: four clips of the allowed shape', () => {
    expect(findings(clipDocument())).toEqual([]);
  });

  it('pins the four names and their duration ranges', () => {
    expect(CLIP_DURATIONS).toEqual({
      idle: [3, 6],
      lie_down: [1, 2.5],
      sleep: [3, 6],
      get_up: [1, 2.5],
    });
  });

  it('rejects a missing, a fifth and a duplicated clip', () => {
    const missing = clipDocument();
    missing.getRoot().listAnimations()[3].dispose();
    expect(findings(missing)).toEqual(['the pack has 0 clips named "get_up", expected 1']);
    const fifth = clipDocument();
    fifth.createAnimation('walk');
    expect(findings(fifth)).toEqual(['the pack has a clip "walk", which is not one of the four']);
    const twice = clipDocument();
    clip(twice, 'sleep').setName('idle');
    expect(findings(twice)).toEqual([
      'the pack has 2 clips named "idle", expected 1',
      'the pack has 0 clips named "sleep", expected 1',
    ]);
  });

  it('rejects CUBICSPLINE, and allows STEP', () => {
    const cubic = clipDocument();
    track(cubic, 'idle', 'rotation').getSampler()!.setInterpolation('CUBICSPLINE');
    expect(findings(cubic)).toEqual([
      'clip "idle", track j02_spine1.rotation: CUBICSPLINE interpolation is not allowed, only LINEAR and STEP',
    ]);
    const step = clipDocument();
    track(step, 'idle', 'rotation').getSampler()!.setInterpolation('STEP');
    expect(findings(step)).toEqual([]);
  });

  it('rejects scale and morph tracks, a translation off the pelvis and any track on the root', () => {
    const scaled = clipDocument();
    const a = clip(scaled, 'sleep');
    const node = track(scaled, 'sleep', 'rotation').getTargetNode()!;
    a.addChannel(
      scaled
        .createAnimationChannel()
        .setTargetNode(node)
        .setTargetPath('scale')
        .setSampler(track(scaled, 'sleep', 'translation').getSampler()!),
    );
    expect(findings(scaled)).toEqual([
      'clip "sleep", track j02_spine1.scale: a scale track is not allowed',
    ]);
    const moved = clipDocument();
    track(moved, 'idle', 'translation').setTargetNode(
      track(moved, 'idle', 'rotation').getTargetNode()!,
    );
    expect(findings(moved)).toEqual([
      'clip "idle", track j02_spine1.translation: the only translation track is on j01_pelvis',
    ]);
    const root = clipDocument();
    const rootNode = root
      .getRoot()
      .listNodes()
      .find((n) => n.getName() === 'j00_root')!;
    track(root, 'idle', 'rotation').setTargetNode(rootNode);
    expect(findings(root)).toEqual([
      'clip "idle", track j00_root.rotation: j00_root stays at the origin and takes no track',
    ]);
  });

  it('rejects a track aimed at a node that is not a joint of the skins', () => {
    const doc = clipDocument();
    track(doc, 'idle', 'rotation').setTargetNode(doc.createNode('prop'));
    expect(findings(doc)).toEqual([
      'clip "idle", track prop.rotation: "prop" is not a joint of the pack\'s skins',
    ]);
  });

  it('rejects times that are off the grid, do not start at 0, do not increase or differ in count', () => {
    const off = clipDocument();
    const input = track(off, 'idle', 'rotation').getSampler()!.getInput()!;
    input.setArray(Float32Array.from([0, 2.02, 4]));
    expect(findings(off)).toEqual([
      'clip "idle", track j02_spine1.rotation: key 1 at 2.0200 s is off the 30 fps grid',
    ]);
    const late = clipDocument();
    track(late, 'idle', 'rotation')
      .getSampler()!
      .getInput()!
      .setArray(Float32Array.from([1 / 30, 2, 4]));
    expect(findings(late)).toEqual([
      'clip "idle", track j02_spine1.rotation: starts at 0.0333 s, not 0',
    ]);
    const flat = clipDocument();
    track(flat, 'idle', 'rotation')
      .getSampler()!
      .getInput()!
      .setArray(Float32Array.from([0, 4, 4]));
    expect(findings(flat)).toEqual([
      'clip "idle", track j02_spine1.rotation: times do not increase at key 2',
    ]);
  });

  it('rejects an output count that does not match the times, and tracks that end apart', () => {
    const short = clipDocument();
    track(short, 'sleep', 'translation')
      .getSampler()!
      .getOutput()!
      .setArray(Float32Array.from([0, 0.5, 0, 0, 0.5, 0]));
    expect(findings(short)).toEqual([
      'clip "sleep", track j01_pelvis.translation: 3 times but 2 outputs (3 values each)',
    ]);
    const apart = clipDocument();
    track(apart, 'sleep', 'translation')
      .getSampler()!
      .getInput()!
      .setArray(Float32Array.from([0, 2, 3.9]));
    expect(findings(apart).join('\n')).toContain('its tracks end at different times');
  });

  it('rejects durations outside the range of the clip', () => {
    const doc = clipDocument();
    for (const channel of clip(doc, 'idle').listChannels()) {
      channel
        .getSampler()!
        .getInput()!
        .setArray(Float32Array.from([0, 1, 2]));
    }
    expect(findings(doc)).toEqual(['clip "idle" lasts 2.0000 s, expected 3 to 6 s']);
  });

  it('measures unit length after the int16 decode: a liar that is not normalised fails', () => {
    expect(QUATERNION_UNIT_TOLERANCE).toBe(5e-4);
    const doc = clipDocument();
    const output = track(doc, 'idle', 'rotation').getSampler()!.getOutput()!;
    output.setArray(output.getArray()!.map((v) => v * 1.02) as Float32Array<ArrayBuffer>);
    expect(findings(doc)).toEqual([
      'clip "idle", track j02_spine1.rotation: a decoded quaternion is off unit length by 2.00e-2',
    ]);
  });

  it('counts a clip without tracks', () => {
    const doc = clipDocument();
    for (const channel of clip(doc, 'idle').listChannels()) channel.dispose();
    expect(findings(doc)).toEqual(['clip "idle" has no tracks']);
  });

  const retime = (doc: Document, name: string, times: number[]) => {
    for (const channel of clip(doc, name).listChannels()) {
      channel.getSampler()!.getInput()!.setArray(Float32Array.from(times));
    }
  };
  const valuesOf = (doc: Document, name: string, path: string) =>
    track(doc, name, path).getSampler()!.getOutput()!;

  // P05: the grid tolerance is a sixth of a millisecond.
  it('allows a key 1e-4 s off the grid and rejects one 2.5e-4 s off', () => {
    const near = clipDocument();
    track(near, 'idle', 'rotation')
      .getSampler()!
      .getInput()!
      .setArray(Float32Array.from([0, 2 + 1e-4, 4]));
    expect(findings(near)).toEqual([]);
    const far = clipDocument();
    track(far, 'idle', 'rotation')
      .getSampler()!
      .getInput()!
      .setArray(Float32Array.from([0, 2 + 2.5e-4, 4]));
    expect(findings(far)).toEqual([
      expect.stringContaining('key 1 at 2.0003 s is off the 30 fps grid'),
    ]);
  });

  // P09b: the maximum of each range is enforced, and the maximum itself passes.
  it('rejects a clip one step over its maximum duration and accepts the maximum', () => {
    for (const [name, max, over] of [
      ['idle', 6, 6.5],
      ['lie_down', 2.5, 2.6],
      ['sleep', 6, 6.5],
      ['get_up', 2.5, 2.6],
    ] as const) {
      const exact = clipDocument();
      retime(exact, name, [0, 1, max]);
      expect(findings(exact)).toEqual([]);
      const long = clipDocument();
      retime(long, name, [0, 1, over]);
      expect(findings(long)).toEqual([
        `clip "${name}" lasts ${over.toFixed(4)} s, expected ${CLIP_DURATIONS[name].join(' to ')} s`,
      ]);
    }
  });

  // P11
  it('rejects two tracks on one node and path and names the joint and the path', () => {
    const doc = clipDocument();
    const original = track(doc, 'idle', 'rotation');
    clip(doc, 'idle').addChannel(
      doc
        .createAnimationChannel()
        .setTargetNode(original.getTargetNode()!)
        .setTargetPath('rotation')
        .setSampler(original.getSampler()!),
    );
    expect(findings(doc)).toEqual(['clip "idle": two tracks on j02_spine1.rotation']);
  });

  // P16
  it('rejects NaN and Infinity in translation and rotation values, and a NaN quaternion that passes the unit test', () => {
    for (const [path, stride, joint] of [
      ['translation', 3, 'j01_pelvis'],
      ['rotation', 4, 'j02_spine1'],
    ] as const) {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
        const doc = clipDocument();
        const output = valuesOf(doc, 'idle', path);
        const array = Float32Array.from(output.getArray()!);
        array[stride + 1] = bad;
        output.setArray(array);
        expect(findings(doc)).toContain(
          `clip "idle", track ${joint}.${path}: has a value that is not a number`,
        );
      }
    }
    const quaternion = clipDocument();
    const output = valuesOf(quaternion, 'idle', 'rotation');
    const array = Float32Array.from(output.getArray()!);
    array[4] = Number.NaN;
    output.setArray(array);
    expect(findings(quaternion)).toEqual([
      'clip "idle", track j02_spine1.rotation: has a value that is not a number',
    ]);
  });

  it('rejects a NaN time, also on a one-key channel, with its own message', () => {
    const one = clipDocument();
    const translation = track(one, 'idle', 'translation').getSampler()!;
    translation.getInput()!.setArray(Float32Array.from([Number.NaN]));
    translation.getOutput()!.setArray(Float32Array.from([0, 0.5, 0]));
    expect(findings(one)).toEqual([
      'clip "idle", track j01_pelvis.translation: has a time that is not a number',
    ]);
    const middle = clipDocument();
    track(middle, 'sleep', 'rotation')
      .getSampler()!
      .getInput()!
      .setArray(Float32Array.from([0, Number.NaN, 4]));
    expect(findings(middle)).toEqual([
      'clip "sleep", track j02_spine1.rotation: has a time that is not a number',
    ]);
  });
});
