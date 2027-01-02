import type { Document } from '@gltf-transform/core';
import { type DecodedChannel, type DecodedPack, readDecodedPack } from '../decodedPack';
import { sampleChannel } from '../poseEvaluator';

export interface WorstKey {
  clip: string;
  joint: string;
  seconds: number;
}

export interface FidelityMeasure {
  /** Largest joint rotation error over every key of every clip, degrees. */
  rotationDeg: number;
  /** Largest translation (and scale) error over every key, millimetres. */
  translationMm: number;
  worst: { rotation: WorstKey | null; translation: WorstKey | null };
  /** Clips, tracks and joints of the intermediate that the optimised pack does not have. */
  missing: string[];
  clips: number;
  keys: number;
}

const channelKey = (pack: DecodedPack, channel: DecodedChannel): string =>
  `${pack.nodes[channel.node]?.name}\u0000${channel.path}`;

function rotationError(a: number[], b: number[]): number {
  const na = Math.hypot(...a);
  const nb = Math.hypot(...b);
  const sign = a.reduce((sum, v, i) => sum + v * b[i], 0) < 0 ? -1 : 1;
  const distance = Math.hypot(...a.map((v, i) => v / na - (sign * b[i]) / nb));
  return (4 * Math.asin(Math.min(1, distance / 2)) * 180) / Math.PI;
}

export const FIDELITY_LIMITS = {
  /** Geometric mean of the shipped 0.0047 deg and a 10 bit requantisation at 0.2227 deg. */
  rotationDeg: 0.032,
  /** Geometric mean of the shipped 0.120 mm and the same 10 bit control at 0.283 mm. */
  translationMm: 0.18,
} as const;

const where = (key: WorstKey | null): string =>
  key ? ` (${key.clip} ${key.joint} at ${key.seconds.toFixed(3)} s)` : '';

export function judgeFidelity(measure: FidelityMeasure): string[] {
  const out = measure.missing.map((name) => `gate 5: the optimised pack lost ${name}`);
  if (measure.clips === 0) out.push('gate 5: no clips to compare across the pipeline');
  if (!(measure.rotationDeg <= FIDELITY_LIMITS.rotationDeg))
    out.push(
      `gate 5: a joint rotation moved ${measure.rotationDeg.toFixed(4)} deg in the pipeline, at most ${FIDELITY_LIMITS.rotationDeg} deg${where(measure.worst.rotation)}`,
    );
  if (!(measure.translationMm <= FIDELITY_LIMITS.translationMm))
    out.push(
      `gate 5: a translation moved ${measure.translationMm.toFixed(3)} mm in the pipeline, at most ${FIDELITY_LIMITS.translationMm} mm${where(measure.worst.translation)}`,
    );
  return out;
}

/** Gate 5 on the two documents of a build: the exported intermediate and the optimised pack, both decoded. */
export function checkPipelineFidelity(intermediate: Document, optimised: Document): string[] {
  return judgeFidelity(measureFidelity(readDecodedPack(intermediate), readDecodedPack(optimised)));
}

/**
 * Gate 5: the clips of the optimised pack against the exported intermediate, at every key time of
 * the intermediate. Rotations are compared as the angle between the two joint rotations, the
 * other tracks as the distance between the two values in millimetres.
 */
export function measureFidelity(
  intermediate: DecodedPack,
  optimised: DecodedPack,
): FidelityMeasure {
  const out: FidelityMeasure = {
    rotationDeg: 0,
    translationMm: 0,
    worst: { rotation: null, translation: null },
    missing: [],
    clips: 0,
    keys: 0,
  };
  for (const clip of intermediate.animations) {
    out.clips++;
    const other = optimised.animations.find((candidate) => candidate.name === clip.name);
    if (!other) {
      out.missing.push(`clip ${clip.name}`);
      continue;
    }
    const tracks = new Map(
      other.channels.map((channel) => [channelKey(optimised, channel), channel]),
    );
    for (const channel of clip.channels) {
      const joint = intermediate.nodes[channel.node]?.name ?? String(channel.node);
      const match = tracks.get(channelKey(intermediate, channel));
      if (!match) {
        out.missing.push(`${clip.name} ${joint} ${channel.path}`);
        continue;
      }
      for (let k = 0; k < channel.times.length; k++) {
        const seconds = channel.times[k];
        const want = Array.from(
          channel.values.subarray(k * channel.stride, (k + 1) * channel.stride),
        );
        const got = sampleChannel(match, seconds);
        out.keys++;
        if (channel.path === 'rotation') {
          const error = rotationError(want, got);
          if (error > out.rotationDeg || out.worst.rotation === null) {
            out.rotationDeg = Math.max(out.rotationDeg, error);
            if (error >= out.rotationDeg) out.worst.rotation = { clip: clip.name, joint, seconds };
          }
        } else {
          const error = Math.hypot(...want.map((v, i) => (v - got[i]) * 1000));
          if (error > out.translationMm || out.worst.translation === null) {
            out.translationMm = Math.max(out.translationMm, error);
            if (error >= out.translationMm)
              out.worst.translation = { clip: clip.name, joint, seconds };
          }
        }
      }
    }
  }
  return out;
}
