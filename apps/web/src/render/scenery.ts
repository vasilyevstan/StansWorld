import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Fog,
  Group,
  HemisphereLight,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  PlaneGeometry,
  Scene,
} from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { FOG_FAR_M, FOG_NEAR_M, SKY_HEX, WATER_LEVEL_M } from './constants';
import { toScene } from './space';
import type { Prop } from '../world/props';

const ROLE_COLOUR: Record<Prop['role'], number> = {
  wall: 0x8d9197,
  deck: 0x8a6a45,
  capsule: 0xe4e2da,
};

function tint(geometry: BufferGeometry, hex: number): BufferGeometry {
  const c = new Color(hex);
  const n = geometry.getAttribute('position').count;
  const colour = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    colour[i * 3] = c.r;
    colour[i * 3 + 1] = c.g;
    colour[i * 3 + 2] = c.b;
  }
  geometry.setAttribute('color', new BufferAttribute(colour, 3));
  return geometry;
}

// One geometry for every prop: a box is a Three.js box turned by its yaw about the scene's up axis
// (the deck's local x axis turns towards +z, which is scene -z), a cylinder is a Three.js cylinder;
// both come out of Three.js wound outward. Everything is merged, so the props are one draw.
export function propsGeometry(props: readonly Prop[]): BufferGeometry | undefined {
  const parts: BufferGeometry[] = [];
  for (const p of props) {
    if (p.kind === 'box') {
      const g = new BoxGeometry(2 * p.halfX, p.y1 - p.y0, 2 * p.halfZ);
      const centre = toScene(p.centreX, (p.y0 + p.y1) / 2, p.centreZ);
      g.applyMatrix4(new Matrix4().makeRotationY(p.yaw).setPosition(centre));
      parts.push(tint(g.index ? g.toNonIndexed() : g, ROLE_COLOUR[p.role]));
    } else {
      const g = new CylinderGeometry(p.radius, p.radius, p.y1 - p.y0, 24);
      g.applyMatrix4(
        new Matrix4().makeTranslation(...toScene(p.x, (p.y0 + p.y1) / 2, p.z).toArray()),
      );
      parts.push(tint(g.toNonIndexed(), ROLE_COLOUR[p.role]));
    }
  }
  if (parts.length === 0) return undefined;
  const merged = mergeGeometries(parts, false);
  for (const g of parts) g.dispose();
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

export interface Scenery {
  scene: Scene;
  props: Mesh | undefined;
  water: Mesh;
  dispose(): void;
}

// The sky, the light, the water and the props. No day or night yet (M3): one fixed sun.
export function buildScenery(props: readonly Prop[]): Scenery {
  const scene = new Scene();
  scene.background = new Color(SKY_HEX);
  scene.fog = new Fog(SKY_HEX, FOG_NEAR_M, FOG_FAR_M);

  scene.add(new HemisphereLight(0xcfe6f7, 0x6b5f49, 1.6));
  const sun = new DirectionalLight(0xfff1d6, 2.2);
  sun.position.set(-120, 200, 80);
  scene.add(sun);

  // The sea: one plane at the water level, past the world's edges on every side.
  const waterGeometry = new PlaneGeometry(3072, 3072);
  waterGeometry.rotateX(-Math.PI / 2);
  const waterMaterial = new MeshLambertMaterial({
    color: 0x2f7fa6,
    transparent: true,
    opacity: 0.55,
    depthWrite: false,
  });
  const water = new Mesh(waterGeometry, waterMaterial);
  water.position.set(512, WATER_LEVEL_M, -512);
  water.name = 'water';
  water.renderOrder = 1;
  scene.add(water);

  const group = new Group();
  const geometry = propsGeometry(props);
  const propMaterial = new MeshLambertMaterial({ vertexColors: true });
  let propsMesh: Mesh | undefined;
  if (geometry) {
    propsMesh = new Mesh(geometry, propMaterial);
    propsMesh.name = 'props';
    group.add(propsMesh);
  }
  scene.add(group);

  return {
    scene,
    props: propsMesh,
    water,
    dispose: () => {
      waterGeometry.dispose();
      waterMaterial.dispose();
      geometry?.dispose();
      propMaterial.dispose();
    },
  };
}
