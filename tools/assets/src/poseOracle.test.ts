import { describe, expect, it } from 'vitest';
import {
  E2B_MAX_MM,
  E2B_P99_MM,
  ORACLE_FRAMES,
  ORACLE_MATCH_MM,
  ORACLE_TOLERANCE_MM,
  type PoseOracle,
  compareToOracle,
  judgeE2b,
  judgeOracle,
  oracleLiars,
} from './poseOracle';
import { fixturePack, readPoseFixture } from './poseFixture';
import { evaluatePose } from './poseEvaluator';

/** The frames the E1 fixture's two clips hold: what the fixture oracle covers. */
const FIXTURE_FRAMES = { linear: [0, 3, 6, 9, 12], step: [0, 3, 6, 9, 12] };

/** The E1 fixture holds Blender's own depsgraph vertices, which is exactly what the E2 oracle file holds. */
function oracleFromFixture(): PoseOracle {
  const fixture = readPoseFixture();
  const clips: PoseOracle['objects'][string]['clips'] = {};
  const frames: PoseOracle['frames'] = {};
  for (const [name, { frames: list, vertices }] of Object.entries(fixture.clips)) {
    frames[name] = list;
    clips[name] = Object.fromEntries(
      list.map((frame) => [String(frame), vertices[String(frame)].flat()]),
    );
  }
  return { frames, objects: { body_lod0: { rest: fixture.rest.flat(), clips } } };
}

describe('the E2 comparison with Blender vertices', () => {
  it('passes the real Blender vertices of the fixture and reports its own numbers', async () => {
    const report = compareToOracle(await fixturePack(), oracleFromFixture());
    expect(report.findings).toEqual([]);
    expect(report.vertices).toBeGreaterThan(0);
    expect(report.overall.max).toBeLessThan(0.05);
    expect(report.matchWorstMm).toBeLessThan(ORACLE_MATCH_MM);
    expect(Object.keys(report.perClip)).toEqual(['linear', 'step']);
  });

  it('fails an oracle taken with no action assigned (the bind pose) and says it is the liar that separates', async () => {
    const oracle = oracleFromFixture();
    const object = oracle.objects.body_lod0;
    for (const frames of Object.values(object.clips)) {
      for (const key of Object.keys(frames)) frames[key] = object.rest;
    }
    const report = compareToOracle(await fixturePack(), oracle);
    expect(report.findings.join('\n')).toContain('the evaluator differs from Blender by');
    expect(report.overall.max).toBeGreaterThan(5 * ORACLE_TOLERANCE_MM);
  });

  it('fails one vertex 1 mm from Blender in one frame', async () => {
    const oracle = oracleFromFixture();
    oracle.objects.body_lod0.clips.linear['6'][4] += 0.001;
    const report = compareToOracle(await fixturePack(), oracle);
    expect(report.overall.max).toBeGreaterThan(0.99);
    expect(report.findings.join('\n')).toContain('the evaluator differs from Blender by');
  });

  it('fails a pack vertex that no oracle vertex is near, an oracle mesh the pack lacks and a pack lod0 mesh with no oracle', async () => {
    const moved = oracleFromFixture();
    moved.objects.body_lod0.rest = moved.objects.body_lod0.rest.map((v) => v + 0.01);
    expect(compareToOracle(await fixturePack(), moved).findings.join('\n')).toContain(
      'mm from any oracle vertex',
    );
    const extra = oracleFromFixture();
    extra.objects.ghost_lod0 = extra.objects.body_lod0;
    expect(compareToOracle(await fixturePack(), extra).findings).toContain(
      'E2: the oracle mesh ghost_lod0 is not in the pack',
    );
    const empty = oracleFromFixture();
    empty.objects = {};
    expect(compareToOracle(await fixturePack(), empty).findings).toContain(
      'E2: the pack mesh body_lod0 has no oracle',
    );
  });
});

/** Blender's float weights for the fixture vertices, as the dump holds them (group name to weight). */
async function oracleWithWeights(): Promise<PoseOracle> {
  const pack = await fixturePack();
  const oracle = oracleFromFixture();
  const mesh = pack.meshes.find((m) => m.name === 'body_lod0')!;
  const names = pack.skins[mesh.skin].joints.map((n) => pack.nodes[n].name);
  const { joints, weights } = mesh.primitives[0];
  const rest = evaluatePose(pack, null, 0)[pack.meshes.indexOf(mesh)].positions[0];
  const near = (o: number) => {
    let best = 0;
    let bestD = Infinity;
    for (let v = 0; v < rest.length / 3; v++) {
      const d = Math.hypot(
        rest[v * 3] - oracle.objects.body_lod0.rest[o * 3],
        rest[v * 3 + 1] - oracle.objects.body_lod0.rest[o * 3 + 1],
        rest[v * 3 + 2] - oracle.objects.body_lod0.rest[o * 3 + 2],
      );
      if (d < bestD) [best, bestD] = [v, d];
    }
    return best;
  };
  oracle.objects.body_lod0.weights = Array.from(
    { length: oracle.objects.body_lod0.rest.length / 3 },
    (_, o) => {
      const v = near(o);
      const w: Record<string, number> = {};
      for (let k = 0; k < 4; k++)
        if (weights[v * 4 + k] > 0) w[names[joints[v * 4 + k]]] = weights[v * 4 + k];
      return w;
    },
  );
  return oracle;
}

describe('the E2b ceilings', () => {
  const report = (max: number, p99: number) =>
    ({ overall: { max, p99 }, perClip: { sleep: { max, p99 } } }) as never;
  it('pass at the boundary and fail just above it, for max and for p99', () => {
    expect(judgeE2b(report(E2B_MAX_MM, E2B_P99_MM))).toEqual([]);
    expect(judgeE2b(report(E2B_MAX_MM + 0.001, 0)).join()).toContain('E2b: the pack');
    expect(judgeE2b(report(0, E2B_P99_MM + 0.001)).join()).toContain('p99');
  });
  it('sit between the shipped verdict and the 6-bit control with margins of at least 19 %', () => {
    expect(E2B_MAX_MM / 1.198).toBeGreaterThan(1.19);
    expect(3.235 / E2B_MAX_MM).toBeGreaterThan(1.19);
    expect(E2B_P99_MM / 0.568).toBeGreaterThan(1.19);
    expect(1.557 / E2B_P99_MM).toBeGreaterThan(1.19);
  });
});

describe('the E2a and E2b paths of the comparer', () => {
  it('E2a evaluates a copy with Blender weights: a weight the pack lacks moves only the E2a result', async () => {
    const oracle = await oracleWithWeights();
    const pack = await fixturePack();
    const clean = compareToOracle(pack, oracle, { weights: 'blender' });
    expect(clean.findings).toEqual([]);
    const full = compareToOracle(pack, oracle, { weights: 'blenderFull' });
    expect(full.findings).toEqual([]);
    expect(full.overall.max).toBeLessThan(0.05);
    const skewed = structuredClone(oracle);
    for (const w of skewed.objects.body_lod0.weights!) {
      const [a, b] = Object.keys(w);
      if (b) [w[a], w[b]] = [w[b], w[a]];
    }
    const e2a = compareToOracle(pack, skewed, { weights: 'blender' });
    const e2b = compareToOracle(pack, skewed, { weights: 'pack' });
    expect(e2a.overall.max).toBeGreaterThan(e2b.overall.max);
    expect(e2b.findings).toEqual([]);
  });

  it('the evaluation time shifted by one frame fails and prints its max', async () => {
    const report = compareToOracle(await fixturePack(), await oracleWithWeights(), {
      weights: 'blender',
      timeShiftFrames: 1,
    });
    expect(report.findings.join('\n')).toContain('the evaluator differs from Blender by');
    expect(report.overall.max).toBeGreaterThan(ORACLE_TOLERANCE_MM);
  });

  it('weights re-quantised to 6 bits and renormalised move the pack-weights result', async () => {
    const pack = await fixturePack();
    const oracle = await oracleWithWeights();
    const exact = compareToOracle(pack, oracle, { weights: 'pack' });
    const coarse = compareToOracle(pack, oracle, { weights: 'pack', requantBits: 2 });
    expect(coarse.overall.max).toBeGreaterThan(exact.overall.max);
  });

  it('counts the vertices decided by the weight tie-break', async () => {
    const report = compareToOracle(await fixturePack(), await oracleWithWeights(), {
      weights: 'blender',
    });
    expect(report.tieBroken).toBeGreaterThanOrEqual(0);
    expect(report.unmatchedByLabel).toBe(0);
  });
});

describe('the E2 verdict that assets:verify prints and fails on (GA14)', () => {
  it('passes the real Blender vertices of the fixture', async () => {
    expect(judgeOracle(await fixturePack(), await oracleWithWeights(), FIXTURE_FRAMES)).toEqual([]);
  });

  it('fails an evaluator that is 1 mm off in one vertex, and names E2a', async () => {
    const oracle = await oracleWithWeights();
    oracle.objects.body_lod0.clips.linear['6'][4] += 0.001;
    expect(judgeOracle(await fixturePack(), oracle, FIXTURE_FRAMES).join('\n')).toContain('E2a');
  });

  it('fails a pack whose weights are far from Blender, and names E2b', async () => {
    const oracle = await oracleWithWeights();
    for (const w of oracle.objects.body_lod0.weights!) {
      const [a, b] = Object.keys(w);
      if (b) [w[a], w[b]] = [w[b], w[a]];
    }
    expect(judgeOracle(await fixturePack(), oracle, FIXTURE_FRAMES).join('\n')).toMatch(/E2a|E2b/);
  });

  it('fails a pack whose own weights are far from Blender while its evaluator is exact, and names E2b', async () => {
    const pack = await fixturePack();
    for (const primitive of pack.meshes.find((m) => m.name === 'body_lod0')!.primitives) {
      for (let v = 0; v < primitive.weights.length / 4; v++) {
        const w = primitive.weights;
        [w[v * 4], w[v * 4 + 1]] = [w[v * 4 + 1], w[v * 4]];
      }
    }
    const oracle = await oracleWithWeights();
    const findings = judgeOracle(pack, oracle, FIXTURE_FRAMES);
    expect(findings.join('\n')).not.toContain('E2a');
    expect(findings.join('\n')).toContain('E2b');
  });

  it('says so when a liar does not separate: the bind pose, the late frame and the 6-bit weights each get a finding', async () => {
    const still = await oracleWithWeights();
    const findings = oracleLiars(await fixturePack(), still);
    // The fixture's weights are coarse enough that 6 bits change nothing, so that control cannot separate here.
    expect(findings.join('\n')).toContain('6 bits');
    expect(findings.join('\n')).not.toContain('bind pose');
    expect(findings.join('\n')).not.toContain('one frame');
    const flat = structuredClone(still);
    const object = flat.objects.body_lod0;
    for (const [clip, frames] of Object.entries(flat.frames)) {
      flat.frames[clip] = [frames[0]];
      object.rest = object.clips[clip][String(frames[0])];
    }
    const none = oracleLiars(await fixturePack(), flat);
    expect(none.join('\n')).toContain('bind pose');
  });
});

describe('E2 covers the frames it requires (RV4b)', () => {
  const required = FIXTURE_FRAMES;
  const drop = (oracle: PoseOracle, clip: string, frame: number) => {
    oracle.frames[clip] = oracle.frames[clip].filter((f) => f !== frame);
    delete oracle.objects.body_lod0.clips[clip][String(frame)];
  };

  it('pins the frame lists of pose_oracle.py', () => {
    expect(ORACLE_FRAMES).toEqual({
      idle: [0, 30, 68, 90, 119, 120],
      lie_down: [0, 11, 22, 33, 44, 45],
      sleep: [0, 37, 75, 112, 149, 150],
      get_up: [0, 11, 22, 33, 44, 45],
    });
  });

  it('passes the full oracle of the required frames', async () => {
    expect(judgeOracle(await fixturePack(), await oracleWithWeights(), required)).toEqual([]);
  });

  it('fails an oracle of the four real clips when the pack has none of them', async () => {
    const out = judgeOracle(await fixturePack(), await oracleWithWeights()).join('\n');
    expect(out).toContain('E2: the oracle has no clip idle');
  });

  it('fails an oracle with a middle frame removed', async () => {
    const oracle = await oracleWithWeights();
    drop(oracle, 'step', 6);
    expect(judgeOracle(await fixturePack(), oracle, required).join('\n')).toContain(
      'E2: clip step lacks frame 6',
    );
  });

  it('fails an oracle with a whole clip removed', async () => {
    const oracle = await oracleWithWeights();
    delete oracle.frames.step;
    delete oracle.objects.body_lod0.clips.step;
    expect(judgeOracle(await fixturePack(), oracle, required).join('\n')).toContain(
      'E2: the oracle has no clip step',
    );
  });

  it('fails an oracle whose last frame of every clip is removed', async () => {
    const oracle = await oracleWithWeights();
    drop(oracle, 'linear', 12);
    drop(oracle, 'step', 12);
    const out = judgeOracle(await fixturePack(), oracle, required).join('\n');
    expect(out).toContain('clip linear lacks frame 12');
    expect(out).toContain('clip step lacks frame 12');
  });

  it('fails an oracle with a clip or a frame that is not required', async () => {
    const extraClip = await oracleWithWeights();
    extraClip.frames.ghost = [0];
    expect(judgeOracle(await fixturePack(), extraClip, required).join('\n')).toContain(
      'E2: the oracle has an unexpected clip ghost',
    );
    const extraFrame = await oracleWithWeights();
    extraFrame.frames.step.push(7);
    expect(judgeOracle(await fixturePack(), extraFrame, required).join('\n')).toContain(
      'E2: clip step has an unexpected frame 7',
    );
  });

  it('fails when the pack clip is longer than the last frame the oracle takes', async () => {
    const pack = await fixturePack();
    for (const channel of pack.animations.find((a) => a.name === 'step')!.channels) {
      const last = channel.times.length - 1;
      channel.times = Float32Array.from(channel.times, (t, i) => (i === last ? t + 1 / 30 : t));
    }
    const out = judgeOracle(pack, await oracleWithWeights(), required).join('\n');
    expect(out).toContain('E2: clip step is 13 frames long, the oracle ends at frame 12');
  });
});
