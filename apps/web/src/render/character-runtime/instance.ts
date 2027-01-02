import {
  AnimationMixer,
  LoopOnce,
  LoopRepeat,
  Sphere,
  SkinnedMesh,
  Vector3,
  type AnimationAction,
  type Bone,
  type Group,
  type Material,
  type Matrix4,
  type Skeleton,
} from 'three';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import type { Asset } from './asset';
import { CharacterRuntimeError } from './errors';
import { mergeClass } from './merge';
import { selectionKey, selectParts } from './partSelect';
import { BANDS, type Band } from './plan';
import { runAll } from './total';

export interface InstanceOptions {
  band: Band;
  // The parts to wear; every part of the pack when absent.
  parts?: readonly string[];
  // One draw per material class (default), or one per part.
  merge?: boolean;
  // Keep three.js's frustum culling. Off by default: a skinned mesh is culled by a sphere taken
  // once, in the pose it had then, and a clip can carry it far from there.
  culled?: boolean;
}

interface Rig {
  skeleton: Skeleton;
  bindMatrix: Matrix4;
}

// One character on screen: a private copy of the pack's skeleton, the meshes of one band (one
// draw per material class), and a mixer that plays the pack's clips on it.
export class CharacterInstance {
  readonly root: Group;
  // A paused instance is not advanced by the runtime's frame update.
  paused = false;
  private readonly parts: string[];
  private readonly mixer: AnimationMixer;
  private readonly rigs = new Map<Band, Rig>();
  private drawn: SkinnedMesh[] = [];
  private heldGeometries: string[] = [];
  private current: AnimationAction | undefined;
  private bandNow: Band;
  private disposed = false;
  private done: Promise<void> | undefined;

  constructor(
    private readonly asset: Asset,
    private readonly options: InstanceOptions,
    private readonly onDispose: (instance: CharacterInstance) => Promise<void>,
  ) {
    this.parts = selectParts(asset.plan.parts, options.parts);
    this.root = clone(asset.template) as Group;
    for (const band of BANDS) {
      const reference = this.root.getObjectByName(
        asset.plan.bands[band].meshes[0].node,
      ) as SkinnedMesh;
      this.rigs.set(band, { skeleton: reference.skeleton, bindMatrix: reference.bindMatrix });
    }
    this.root.getObjectByName('Parts')?.removeFromParent();
    this.mixer = new AnimationMixer(this.root);
    this.bandNow = options.band;
    try {
      this.build(options.band);
    } catch (error) {
      try {
        this.teardown();
      } catch {
        // The build's own error is the one that matters.
      }
      throw error;
    }
    const first = asset.clips.find((c) => c.name === 'idle') ?? asset.clips[0];
    if (first) this.play(first.name, 0);
  }

  get band(): Band {
    return this.bandNow;
  }

  setBand(band: Band): void {
    this.live();
    if (band === this.bandNow) return;
    let failed = false;
    let first: unknown;
    try {
      this.teardown();
    } catch (error) {
      failed = true;
      first = error;
    }
    this.bandNow = band;
    try {
      if (!this.disposed) this.build(band);
    } catch (error) {
      if (!failed) first = error;
      failed = true;
    }
    if (failed) throw first;
  }

  // Starts a clip from its beginning; the one playing fades out over `fadeS` seconds while this
  // one fades in.
  play(name: string, fadeS: number): void {
    this.live();
    const clip = this.asset.clips.find((c) => c.name === name);
    if (!clip) throw new CharacterRuntimeError('unknown-clip', `the pack has no clip ${name}`);
    const next = this.mixer.clipAction(clip);
    const previous = this.current;
    next.reset().setLoop(LoopRepeat, Infinity);
    next.clampWhenFinished = false;
    next.play();
    if (previous && previous !== next) {
      if (fadeS > 0) next.crossFadeFrom(previous, fadeS, false);
      else previous.stop();
    }
    this.current = next;
  }

  // Shows one clip at one moment of its own time, held there (the last key included).
  seekTo(name: string, seconds: number): void {
    this.live();
    const clip = this.asset.clips.find((c) => c.name === name);
    if (!clip) throw new CharacterRuntimeError('unknown-clip', `the pack has no clip ${name}`);
    this.mixer.stopAllAction();
    const action = this.mixer.clipAction(clip);
    action.reset().setLoop(LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();
    this.current = action;
    this.mixer.setTime(seconds);
    this.paused = true;
  }

  // The mixer runs at this speed; 0 stops it.
  setTimeScale(scale: number): void {
    this.live();
    this.mixer.timeScale = scale;
  }

  update(seconds: number): void {
    this.live();
    this.mixer.update(seconds);
  }

  // Joint positions of the current band, in the instance's own axes.
  jointPositions(only?: string): Record<string, [number, number, number]> {
    this.live();
    this.root.updateMatrixWorld(true);
    const out: Record<string, [number, number, number]> = {};
    const v = new Vector3();
    for (const bone of this.rig().skeleton.bones) {
      if (only !== undefined && bone.name !== only) continue;
      this.root.worldToLocal(v.setFromMatrixPosition(bone.matrixWorld));
      out[bone.name] = [v.x, v.y, v.z];
    }
    return out;
  }

  // The local rotation of a joint of the whole armature, whether or not this band keeps it.
  jointQuaternion(name: string): [number, number, number, number] {
    this.live();
    const bone = this.root.getObjectByName(name) as Bone | undefined;
    if (!bone) throw new CharacterRuntimeError('unknown-part', `the pack has no joint ${name}`);
    return [bone.quaternion.x, bone.quaternion.y, bone.quaternion.z, bone.quaternion.w];
  }

  // The sphere three.js culls the drawn meshes by, in scene axes (made now when it has none).
  cullingSphere(): Sphere {
    this.live();
    this.root.updateMatrixWorld(true);
    const out = new Sphere();
    let first = true;
    for (const mesh of this.drawn) {
      if (!mesh.boundingSphere) mesh.computeBoundingSphere();
      const sphere = (mesh.boundingSphere as Sphere).clone().applyMatrix4(mesh.matrixWorld);
      if (first) out.copy(sphere);
      else out.union(sphere);
      first = false;
    }
    return out;
  }

  // Idempotent. Every step runs even when user code (a listener) throws, the holder goes back
  // once whatever happens, and the promise rejects with the first error. Resolves when the
  // instance and, if it was the last, its pack are released.
  dispose(): Promise<void> {
    if (this.done) return this.done;
    this.disposed = true;
    // the memo exists before any user code runs, so a listener that disposes again gets this one
    let settle!: (result: Promise<void>) => void;
    this.done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    let failed = false;
    let first: unknown;
    try {
      runAll([
        () => this.mixer.stopAllAction(),
        () => this.mixer.uncacheRoot(this.root),
        () => this.teardown(),
        () => {
          for (const rig of this.rigs.values()) rig.skeleton.dispose();
        },
        () => this.root.removeFromParent(),
      ]);
    } catch (error) {
      failed = true;
      first = error;
    }
    let giveBack: Promise<void>;
    try {
      giveBack = this.onDispose(this);
    } catch (error) {
      giveBack = Promise.reject(error);
    }
    settle(
      giveBack.then(
        () => {
          if (failed) throw first;
        },
        (error: unknown) => {
          throw failed ? first : error;
        },
      ),
    );
    return this.done;
  }

  private live(): void {
    if (this.disposed)
      throw new CharacterRuntimeError('disposed', 'this character instance is disposed');
  }

  private rig(): Rig {
    return this.rigs.get(this.bandNow) as Rig;
  }

  private build(band: Band): void {
    const plan = this.asset.plan.bands[band];
    const rig = this.rigs.get(band) as Rig;
    const selection = selectionKey(this.asset.plan.parts, this.options.parts);
    let failed = false;
    let first: unknown;
    // a listener that throws on attach must not leave a mesh out of the band
    const add = (geometry: SkinnedMesh['geometry'], material: Material, name: string): void => {
      if (this.disposed) return;
      try {
        this.add(geometry, material, name, rig);
      } catch (error) {
        if (!failed) first = error;
        failed = true;
      }
    };
    try {
      for (const cls of plan.classes) {
        // nothing is attached to an instance after its dispose() was called
        if (this.disposed) break;
        const planned = plan.meshes.filter((m) => m.class === cls && this.parts.includes(m.part));
        if (planned.length === 0) continue;
        const nodes = planned.map((m) => this.asset.meshNode(m.node));
        if (this.options.merge === false) {
          for (const node of nodes) add(node.geometry, node.material as Material, node.name);
          continue;
        }
        const material = nodes[0].material as Material;
        if (nodes.some((n) => n.material !== material))
          throw new CharacterRuntimeError(
            'material-mismatch',
            `the ${cls} parts of band ${band} do not share one material, so they cannot be one draw`,
          );
        const held = this.asset.acquireMerged(band, selection, cls, () =>
          mergeClass(nodes.map((n) => n.geometry)),
        );
        this.heldGeometries.push(held.key);
        add(held.geometry, material, `${band}_${cls}`);
      }
    } catch (error) {
      if (!failed) first = error;
      failed = true;
    }
    if (failed) throw first;
  }

  private add(geometry: SkinnedMesh['geometry'], material: Material, name: string, rig: Rig): void {
    const mesh = new SkinnedMesh(geometry, material);
    mesh.name = name;
    mesh.frustumCulled = this.options.culled === true;
    mesh.bind(rig.skeleton, rig.bindMatrix);
    this.drawn.push(mesh);
    this.root.add(mesh);
  }

  private teardown(): void {
    const drawn = this.drawn;
    const keys = this.heldGeometries;
    const skeleton = this.rig().skeleton;
    this.drawn = [];
    this.heldGeometries = [];
    runAll([
      ...drawn.map((mesh) => () => mesh.removeFromParent()),
      ...keys.map((key) => () => this.asset.releaseMerged(key)),
      () => skeleton.dispose(),
    ]);
  }
}
