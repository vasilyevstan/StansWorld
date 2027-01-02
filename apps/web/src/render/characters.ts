import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CapsuleGeometry,
  Color,
  Group,
  InstancedMesh,
  Matrix4,
  MeshLambertMaterial,
} from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { CHARACTER_HEIGHT_M, CHARACTER_RADIUS_M } from './constants';
import { headingToYaw, modelYawOf, toScene } from './space';

export interface BodyPose {
  id: number;
  x: number;
  z: number;
  // Wire heading steps.
  heading: number;
  lying: boolean;
}

// What the scene knows about a character besides where it stands: the name and the look the
// cosmonaut model will dress it in (the placeholder ignores both).
export interface CharacterProfile {
  id: number;
  revision: number;
  name: string;
  appearance: Uint8Array;
}

export interface CharacterFrame {
  bodies: readonly BodyPose[];
  groundAt(x: number, z: number): number;
  profile(id: number): CharacterProfile | undefined;
}

// The seam between the scene and what draws a character. M2b-1c has the placeholder below; the
// cosmonaut replaces it without the scene, the camera or the nameplates changing.
export interface CharacterLayer {
  readonly object: Group;
  update(frame: CharacterFrame): void;
  dispose(): void;
}

const HALF_M = CHARACTER_HEIGHT_M / 2;
const INITIAL_CAPACITY = 64;

// A hue from the id (golden-ratio steps), kept in the blues, purples, reds and oranges so a body
// never takes the green of the grass.
export function bodyColour(id: number): Color {
  const h = (id * 0.6180339887) % 1;
  return new Color().setHSL(((h * 240 + 170) % 360) / 360, 0.6, 0.55);
}

const lyingTilt = new Matrix4().makeRotationZ(Math.PI / 2);

// The instance matrix of one body: its centre is half a body above the ground (0.3 m when lying
// down, on its side) at its place, turned to its heading.
export function bodyMatrix(pose: BodyPose, ground: number, out = new Matrix4()): Matrix4 {
  const centre = toScene(pose.x, ground + (pose.lying ? CHARACTER_RADIUS_M : HALF_M), pose.z);
  out.makeRotationY(modelYawOf(headingToYaw(pose.heading)));
  if (pose.lying) out.multiply(lyingTilt);
  return out.setPosition(centre);
}

function paint(g: BufferGeometry, hex: number): BufferGeometry {
  const c = new Color(hex);
  const n = g.getAttribute('position').count;
  const colour = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) c.toArray(colour, i * 3);
  g.setAttribute('color', new BufferAttribute(colour, 3));
  return g;
}

// A capsule 1.2 m tall and 0.6 m across with a dark visor on its front (scene -z).
export function placeholderGeometry(): BufferGeometry {
  const body = paint(
    new CapsuleGeometry(CHARACTER_RADIUS_M, CHARACTER_HEIGHT_M - 2 * CHARACTER_RADIUS_M, 4, 12),
    0xffffff,
  );
  const visor = new BoxGeometry(0.36, 0.14, 0.1);
  visor.translate(0, 0.3, -(CHARACTER_RADIUS_M - 0.02));
  paint(visor, 0x1d2430);
  const merged = mergeGeometries([body, visor], false);
  body.dispose();
  visor.dispose();
  merged.computeBoundingBox();
  return merged;
}

class Batch {
  mesh: InstancedMesh;
  constructor(
    private readonly geometry: BufferGeometry,
    private readonly material: MeshLambertMaterial,
    private readonly parent: Group,
    readonly name: string,
    capacity = INITIAL_CAPACITY,
  ) {
    this.mesh = this.create(capacity);
  }

  private create(capacity: number): InstancedMesh {
    const mesh = new InstancedMesh(this.geometry, this.material, capacity);
    mesh.name = this.name;
    mesh.frustumCulled = false;
    mesh.count = 0;
    this.parent.add(mesh);
    return mesh;
  }

  ensure(n: number): void {
    if (n <= this.mesh.instanceMatrix.count) return;
    let capacity = this.mesh.instanceMatrix.count;
    while (capacity < n) capacity *= 2;
    this.parent.remove(this.mesh);
    this.mesh.dispose();
    this.mesh = this.create(capacity);
  }
}

// Every body is one instance of one mesh: awake and sleeping players are drawn in two
// submissions (standing and lying), however many there are.
export class PlaceholderCharacters implements CharacterLayer {
  readonly object = new Group();
  private readonly geometry = placeholderGeometry();
  private readonly material = new MeshLambertMaterial({ vertexColors: true });
  private readonly standing = new Batch(this.geometry, this.material, this.object, 'standing');
  private readonly lying = new Batch(this.geometry, this.material, this.object, 'lying');
  private readonly m = new Matrix4();

  update(frame: CharacterFrame): void {
    const up = frame.bodies.filter((b) => !b.lying);
    const down = frame.bodies.filter((b) => b.lying);
    this.fill(this.standing, up, frame);
    this.fill(this.lying, down, frame);
  }

  private fill(batch: Batch, bodies: readonly BodyPose[], frame: CharacterFrame): void {
    batch.ensure(bodies.length);
    const { mesh } = batch;
    bodies.forEach((b, i) => {
      mesh.setMatrixAt(i, bodyMatrix(b, frame.groundAt(b.x, b.z), this.m));
      mesh.setColorAt(i, bodyColour(b.id));
    });
    mesh.count = bodies.length;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.visible = bodies.length > 0;
  }

  dispose(): void {
    this.standing.mesh.dispose();
    this.lying.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}
