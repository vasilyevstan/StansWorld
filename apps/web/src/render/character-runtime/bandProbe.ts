import {
  AnimationMixer,
  Color,
  CylinderGeometry,
  DirectionalLight,
  HemisphereLight,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  type Object3D,
  PerspectiveCamera,
  SRGBColorSpace,
  Scene,
  WebGLRenderTarget,
  type WebGLRenderer,
} from 'three';
import { type BandSpec } from '@stansworld/characters';
import { SleepBandLayer } from './sleepBandLayer';

export interface BandRenderRequest {
  // The band as drawn (the test may have changed it: a control).
  spec: BandSpec;
  // The bind-to-posed matrix of the head joint, 16 numbers, column-major.
  matrix: number[];
  // The camera, in the frame of the pose (metres): where it is and what it looks at.
  position: [number, number, number];
  target: [number, number, number];
  // The frame of the whole view is 1920x1080 times this; only a crop round the target is drawn.
  scale: number;
  crop: number;
  night: number;
  // A control: the letters are not drawn.
  blankText?: boolean;
  // A control: the rim the band sits on is not there.
  noRim?: boolean;
  // Draw this pack (a glTF, in the first frame of a clip) in the place of the stand-in rim.
  pack?: { url: string; clip: string; seconds: number };
}

export interface BandRender {
  width: number;
  height: number;
  // Base64 of 8-bit rows, top row first: one byte a pixel for ink and strip, RGBA for the lit pass.
  ink: string;
  strip: string;
  lit: string;
}

const FRAME_WIDTH = 1920;
const FRAME_HEIGHT = 1080;
const FOV_DEG = 60;
// What the band is judged over: the scenery's lights (scenery.ts), dimmed by night.
const DAY_HEMI = 1.6;
const DAY_SUN = 2.2;
const NIGHT_LIGHT = 0.12;

function base64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

function topDown(pixels: Uint8Array, width: number, height: number, channels: number): Uint8Array {
  const out = new Uint8Array(pixels.length);
  const row = width * channels;
  for (let y = 0; y < height; y++)
    out.set(pixels.subarray(y * row, (y + 1) * row), (height - 1 - y) * row);
  return out;
}

// A pack, posed, kept for the next call (this is a test probe: the page is closed after it). Only
// the geometry matters here, so the page serves the pack without its textures.
const packs = new Map<string, Promise<Object3D>>();

function loadPack(pack: { url: string; clip: string; seconds: number }): Promise<Object3D> {
  const key = `${pack.url}|${pack.clip}|${pack.seconds}`;
  let loaded = packs.get(key);
  if (!loaded) {
    loaded = (async () => {
      const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
        import('three/addons/loaders/GLTFLoader.js'),
        import('three/addons/libs/meshopt_decoder.module.js'),
      ]);
      const text = await (await fetch(pack.url)).text();
      const json = JSON.parse(text) as {
        textures?: unknown;
        images?: unknown;
        extensionsRequired?: unknown;
        materials?: { name?: string; alphaMode?: string }[];
      };
      delete json.textures;
      delete json.images;
      delete json.extensionsRequired;
      json.materials = (json.materials ?? []).map((m) => ({
        name: m.name,
        alphaMode: m.alphaMode,
      }));
      const base = pack.url.slice(0, pack.url.lastIndexOf('/') + 1);
      const gltf = await new GLTFLoader()
        .setMeshoptDecoder(MeshoptDecoder)
        .parseAsync(JSON.stringify(json), base);
      const clip = gltf.animations.find((a) => a.name === pack.clip);
      if (!clip) throw new Error(`the pack has no clip ${pack.clip}`);
      const mixer = new AnimationMixer(gltf.scene);
      mixer.clipAction(clip).play();
      mixer.setTime(pack.seconds);
      gltf.scene.traverse((node) => {
        if (node.name.includes('_lod') && !node.name.endsWith('_lod0')) node.visible = false;
      });
      gltf.scene.updateMatrixWorld(true);
      return gltf.scene;
    })();
    packs.set(key, loaded);
  }
  return loaded;
}

// Draws one band, on a stand-in for the rim of the dome it sits on (or on a real pack), into render
// targets of the scene's own renderer and reads the ink, the strip and the lit colours back.
// Nothing of the scene is touched: it owns its scene, its lights and its targets, and frees them
// before it returns.
export async function renderBand(
  renderer: WebGLRenderer,
  request: BandRenderRequest,
): Promise<BandRender> {
  const character = request.pack ? await loadPack(request.pack) : undefined;
  const { spec, crop } = request;
  const pose = new Matrix4().fromArray(request.matrix);
  const scene = new Scene();
  const hemi = new HemisphereLight(0xcfe6f7, 0x6b5f49, 0);
  const sun = new DirectionalLight(0xfff1d6, 0);
  sun.position.set(-120, 200, 80);
  scene.add(hemi, sun);

  // The rim's outer lip is 1 mm under the band's radius by the band's own contract.
  const rimRadius = 0.189;
  const height = spec.yMaxM - spec.yMinM;
  const rimMaterial = new MeshLambertMaterial({ color: new Color('#d9dde0') });
  const flatRim = new MeshBasicMaterial({ color: 0x000000 });
  const rim = new Mesh<CylinderGeometry, MeshLambertMaterial | MeshBasicMaterial>(
    new CylinderGeometry(rimRadius, rimRadius, height + 0.02, 96, 1, true),
    rimMaterial,
  );
  rim.position.set(0, (spec.yMinM + spec.yMaxM) / 2, 0);
  rim.updateMatrix();
  rim.matrix.premultiply(pose);
  rim.matrixAutoUpdate = false;
  rim.visible = !request.noRim && !character;
  scene.add(rim);

  const layer = new SleepBandLayer(spec, { capacity: 16 });
  if (request.blankText) {
    (layer.mask.image.data as Uint8Array).fill(0);
    layer.mask.needsUpdate = true;
  }
  layer.setInstances(request.matrix);
  scene.add(layer.object);
  const swapped: { mesh: Mesh; material: Mesh['material']; visible: boolean }[] = [];
  if (character) scene.add(character);

  const camera = new PerspectiveCamera(FOV_DEG, FRAME_WIDTH / FRAME_HEIGHT, 0.05, 60);
  const width = Math.round(FRAME_WIDTH * request.scale);
  const full = Math.round(FRAME_HEIGHT * request.scale);
  camera.setViewOffset(width, full, (width - crop) / 2, (full - crop) / 2, crop, crop);
  camera.position.set(...request.position);
  camera.up.set(0, 1, 0);
  camera.lookAt(...request.target);
  camera.updateMatrixWorld(true);

  const lit = new WebGLRenderTarget(crop, crop, { depthBuffer: true });
  lit.texture.colorSpace = SRGBColorSpace;
  const flat = new WebGLRenderTarget(crop, crop, { depthBuffer: true });
  const previous = renderer.getRenderTarget();
  try {
    const night = Math.max(0, Math.min(1, request.night));
    const dim = 1 - night * (1 - NIGHT_LIGHT);
    hemi.intensity = DAY_HEMI * dim;
    sun.intensity = DAY_SUN * dim;
    layer.setNight(night);
    layer.setFlat(false);
    scene.background = new Color(0x4a6a83);
    renderer.setRenderTarget(lit);
    renderer.clear();
    renderer.render(scene, camera);
    const litPixels = new Uint8Array(crop * crop * 4);
    renderer.readRenderTargetPixels(lit, 0, 0, crop, crop, litPixels);

    layer.setFlat(true);
    rim.material = flatRim;
    // The body as an occluder: opaque parts black, glass not there.
    character?.traverse((node) => {
      const mesh = node as Mesh;
      if (!mesh.isMesh) return;
      const material = mesh.material as { transparent?: boolean };
      swapped.push({ mesh, material: mesh.material, visible: mesh.visible });
      if (material.transparent) mesh.visible = false;
      else mesh.material = flatRim;
    });
    scene.background = new Color(0x000000);
    renderer.setRenderTarget(flat);
    renderer.clear();
    renderer.render(scene, camera);
    const flatPixels = new Uint8Array(crop * crop * 4);
    renderer.readRenderTargetPixels(flat, 0, 0, crop, crop, flatPixels);
    const ink = new Uint8Array(crop * crop);
    const strip = new Uint8Array(crop * crop);
    for (let i = 0; i < ink.length; i++) {
      ink[i] = flatPixels[i * 4];
      strip[i] = flatPixels[i * 4 + 1];
    }
    return {
      width: crop,
      height: crop,
      ink: base64(topDown(ink, crop, crop, 1)),
      strip: base64(topDown(strip, crop, crop, 1)),
      lit: base64(topDown(litPixels, crop, crop, 4)),
    };
  } finally {
    renderer.setRenderTarget(previous);
    for (const { mesh, material, visible } of swapped) {
      mesh.material = material;
      mesh.visible = visible;
    }
    if (character) scene.remove(character);
    lit.dispose();
    flat.dispose();
    layer.dispose();
    rim.geometry.dispose();
    rimMaterial.dispose();
    flatRim.dispose();
    hemi.dispose();
    sun.dispose();
  }
}
