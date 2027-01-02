import type { DecodedChannel, DecodedPack } from '../decodedPack';

/** The four clips of the sleep slice and the duration each may have, in seconds (brief, M1c-2a). */
export const CLIP_DURATIONS: Readonly<Record<string, readonly [min: number, max: number]>> = {
  idle: [3, 6],
  lie_down: [1, 2.5],
  sleep: [3, 6],
  get_up: [1, 2.5],
};

export const FPS = 30;
/** Times are float32 on a 1/30 s grid; half a percent of a frame is well above the encoding error. */
const GRID_TOLERANCE = 1 / FPS / 200;
/** A decoded int16 quaternion is off unit length by about 3e-5; a non-normalised liar is off by 2e-2. */
export const QUATERNION_UNIT_TOLERANCE = 5e-4;
export const PELVIS = 'j01_pelvis';
const ROOT = 'j00_root';
export const NEEDS_DECODED_PACK = 'the pose gates need the decoded pack';

const fixed = (value: number) => value.toFixed(4);

function checkChannel(
  clip: string,
  channel: DecodedChannel,
  pack: DecodedPack,
  jointNodes: ReadonlySet<number>,
  add: (message: string) => void,
): void {
  const name = pack.nodes[channel.node]?.name ?? `#${channel.node}`;
  const where = `clip "${clip}", track ${name}.${channel.path}`;
  if (!jointNodes.has(channel.node)) add(`${where}: "${name}" is not a joint of the pack's skins`);
  if (name === ROOT) add(`${where}: ${ROOT} stays at the origin and takes no track`);
  if (channel.path === 'scale' || channel.path === 'weights') {
    add(`${where}: a ${channel.path} track is not allowed`);
    return;
  }
  if (channel.path === 'translation' && name !== PELVIS) {
    add(`${where}: the only translation track is on ${PELVIS}`);
  }
  if (channel.interpolation !== 'LINEAR' && channel.interpolation !== 'STEP') {
    add(`${where}: ${channel.interpolation} interpolation is not allowed, only LINEAR and STEP`);
    return;
  }
  const { times, values, stride } = channel;
  if (times.length === 0) return add(`${where}: has no keys`);
  if (values.length !== times.length * stride) {
    return add(
      `${where}: ${times.length} times but ${values.length / stride} outputs (${stride} values each)`,
    );
  }
  if (times.some((time) => !Number.isFinite(time))) {
    return add(`${where}: has a time that is not a number`);
  }
  if (Math.abs(times[0]) > GRID_TOLERANCE) add(`${where}: starts at ${fixed(times[0])} s, not 0`);
  for (let i = 0; i < times.length; i++) {
    const frame = times[i] * FPS;
    if (Math.abs(frame - Math.round(frame)) * (1 / FPS) > GRID_TOLERANCE) {
      add(`${where}: key ${i} at ${fixed(times[i])} s is off the ${FPS} fps grid`);
      break;
    }
    if (i > 0 && !(times[i] > times[i - 1])) {
      add(`${where}: times do not increase at key ${i}`);
      break;
    }
  }
  if (values.some((value) => !Number.isFinite(value)))
    add(`${where}: has a value that is not a number`);
  if (channel.path === 'rotation') {
    let worst = 0;
    for (let i = 0; i < times.length; i++) {
      const off = Math.abs(Math.hypot(...values.subarray(i * 4, i * 4 + 4)) - 1);
      worst = Math.max(worst, off);
    }
    if (worst > QUATERNION_UNIT_TOLERANCE) {
      add(`${where}: a decoded quaternion is off unit length by ${worst.toExponential(2)}`);
    }
  }
}

/**
 * Gate 1 (GT3), a pure function over a decoded pack: exactly the four clips, each with a duration
 * in range; every track on a joint of the skins, rotation on any joint but the root, translation
 * on the pelvis only, no scale or morph track; LINEAR or STEP; times start at 0, strictly
 * increase, sit on the 30 fps grid and match their outputs; decoded quaternions have unit length.
 */
export function checkClipStructure(pack: DecodedPack): string[] {
  const findings: string[] = [];
  const add = (message: string) => findings.push(message);
  const jointNodes = new Set(pack.skins.flatMap((skin) => skin.joints));
  const names = pack.animations.map((animation) => animation.name);
  for (const expected of Object.keys(CLIP_DURATIONS)) {
    const count = names.filter((name) => name === expected).length;
    if (count !== 1) add(`the pack has ${count} clips named "${expected}", expected 1`);
  }
  for (const name of new Set(names)) {
    if (!(name in CLIP_DURATIONS))
      add(`the pack has a clip "${name}", which is not one of the four`);
  }
  for (const animation of pack.animations) {
    if (!(animation.name in CLIP_DURATIONS)) continue;
    const clip = animation.name;
    if (animation.channels.length === 0) add(`clip "${clip}" has no tracks`);
    const seen = new Set<string>();
    const ends = new Set<string>();
    for (const channel of animation.channels) {
      const key = `${channel.node}.${channel.path}`;
      if (seen.has(key)) {
        add(`clip "${clip}": two tracks on ${pack.nodes[channel.node]?.name}.${channel.path}`);
      }
      seen.add(key);
      checkChannel(clip, channel, pack, jointNodes, add);
      const last = channel.times[channel.times.length - 1];
      if (channel.times.length > 0 && Number.isFinite(last)) ends.add(fixed(last));
    }
    if (ends.size > 1) {
      add(`clip "${clip}": its tracks end at different times (${[...ends].sort().join(', ')} s)`);
    }
    const [min, max] = CLIP_DURATIONS[clip];
    const duration = Math.max(0, ...[...ends].map(Number));
    if (ends.size > 0 && (duration < min || duration > max)) {
      add(`clip "${clip}" lasts ${fixed(duration)} s, expected ${min} to ${max} s`);
    }
  }
  return findings;
}
