import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type DecodedPack, readDecodedPack } from './decodedPack';
import { createIO } from './loader';
import { repoRoot } from './paths';
import { evaluatePose } from './poseEvaluator';

export const POSE_FIXTURE = path.join(repoRoot, 'assets/blender/fixtures/pose_fixture.json');

export interface PoseFixture {
  glb: string;
  /** The unposed Blender vertices (Y up); the exporter splits and reorders vertices, so packs are matched on these. */
  rest: number[][];
  clips: Record<string, { frames: number[]; vertices: Record<string, number[][]> }>;
}

export const readPoseFixture = (): PoseFixture =>
  JSON.parse(readFileSync(POSE_FIXTURE, 'utf8')) as PoseFixture;

export async function fixturePack(fixture: PoseFixture = readPoseFixture()): Promise<DecodedPack> {
  const io = await createIO();
  return readDecodedPack(await io.readBinary(new Uint8Array(Buffer.from(fixture.glb, 'base64'))));
}

/** Worst vertex distance, in millimetres, between the evaluator and Blender's depsgraph, over every clip and frame. */
export function worstMm(pack: DecodedPack, fixture: PoseFixture = readPoseFixture()): number {
  const unposed = readPoseOwnRest(pack);
  const source = unposed.map((p) => {
    let best = 0;
    let bestD = Infinity;
    fixture.rest.forEach((r, i) => {
      const d = Math.hypot(p[0] - r[0], p[1] - r[1], p[2] - r[2]);
      if (d < bestD) [best, bestD] = [i, d];
    });
    if (bestD > 1e-3) throw new Error(`a pack vertex matches no Blender vertex (${bestD} m)`);
    return best;
  });
  let worst = 0;
  for (const [clip, { frames, vertices }] of Object.entries(fixture.clips)) {
    for (const frame of frames) {
      const [mesh] = evaluatePose(pack, clip, frame / 30);
      const posed = mesh.positions[0];
      source.forEach((original, v) => {
        const expected = vertices[String(frame)][original];
        const d = Math.hypot(
          posed[v * 3] - expected[0],
          posed[v * 3 + 1] - expected[1],
          posed[v * 3 + 2] - expected[2],
        );
        worst = Math.max(worst, d * 1000);
      });
    }
  }
  return worst;
}

/** The pack's vertices as stored, which for a rig at the origin is the Blender rest pose. */
function readPoseOwnRest(pack: DecodedPack): number[][] {
  const positions = pack.meshes[0].primitives[0].positions;
  const out: number[][] = [];
  for (let v = 0; v < positions.length / 3; v++) {
    out.push([positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]]);
  }
  return out;
}
