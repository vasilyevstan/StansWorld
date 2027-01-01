const COMPONENT_BYTES = new Map([
  [5120, 1],
  [5121, 1],
  [5122, 2],
  [5123, 2],
  [5125, 4],
  [5126, 4],
]);
const TYPE_COMPONENTS = new Map([
  ['SCALAR', 1],
  ['VEC2', 2],
  ['VEC3', 3],
  ['VEC4', 4],
  ['MAT2', 4],
  ['MAT3', 9],
  ['MAT4', 16],
]);
const MAX_FINDINGS = 20;
const MESHOPT_MODES = ['ATTRIBUTES', 'TRIANGLES', 'INDICES'];
const MESHOPT_FILTERS = ['NONE', 'OCTAHEDRAL', 'QUATERNION', 'EXPONENTIAL'];
const ANIMATION_PATHS = ['translation', 'rotation', 'scale', 'weights'];

type Entry = Record<string, unknown>;

export const isEntry = (value: unknown): value is Entry =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isStride = (value: unknown): value is number => isCount(value) && value > 0;

/**
 * G11 (shape): what a loader follows without looking. The file says it is glTF 2.0, every
 * reference names something that exists, every byte range lies inside the buffer it points at, and
 * the node hierarchy is a set of trees. It is not a validator of the whole format: it covers the
 * properties whose damage leaves a file that hashes correctly and still cannot be drawn, and the
 * types the other gates read without checking. A value of the wrong type is a finding and is never
 * skipped: what a check cannot read it cannot vouch for. `gltfShape.sweep.test.ts` replaces every
 * value of a pack with wrong ones and requires that whatever the loader cannot read is refused by
 * the checker. Any finding means the other gates must not run.
 */
export function checkGltfShape(json: unknown): string[] {
  if (!isEntry(json)) return ['the root must be an object'];
  const findings: string[] = [];

  const table = (name: string): Entry[] => {
    const value = json[name];
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      findings.push(`${name} must be a list`);
      return [];
    }
    return value.map((entry: unknown, index) => {
      if (isEntry(entry)) return entry;
      findings.push(`${name} ${index} must be an object`);
      return {};
    });
  };
  const reference = (
    where: string,
    what: string,
    index: unknown,
    size: number,
    required = false,
  ) => {
    if (index === undefined) {
      if (required) findings.push(`${where}: ${what} is missing`);
    } else if (!isCount(index) || index >= size) {
      findings.push(`${where}: ${what} ${String(index)} does not exist`);
    }
  };
  const text = (where: string, key: string, value: unknown) => {
    if (value !== undefined && typeof value !== 'string') {
      findings.push(`${where}: ${key} must be text`);
    }
  };
  const object = (where: string, key: string, value: unknown) => {
    if (value !== undefined && !isEntry(value)) findings.push(`${where}: ${key} must be an object`);
  };
  const numbers = (where: string, key: string, value: unknown, length: number) => {
    const valid =
      Array.isArray(value) &&
      value.length === length &&
      value.every((entry) => typeof entry === 'number' && Number.isFinite(entry));
    if (value !== undefined && !valid) findings.push(`${where}: ${key} must be ${length} numbers`);
  };
  const list = (where: string, key: string, value: unknown, size: number, what: string) => {
    if (value === undefined) return;
    if (!Array.isArray(value)) {
      findings.push(`${where}: ${key} must be a list`);
      return;
    }
    for (const entry of value) reference(where, what, entry, size, true);
  };

  if (!isEntry(json.asset) || json.asset.version !== '2.0') {
    findings.push('asset.version must be "2.0"');
  }
  for (const key of ['extensionsUsed', 'extensionsRequired']) {
    const names = json[key];
    if (
      names !== undefined &&
      !(Array.isArray(names) && names.every((n) => typeof n === 'string'))
    ) {
      findings.push(`${key} must be a list of names`);
    }
  }
  const buffers = table('buffers');
  const views = table('bufferViews');
  const accessors = table('accessors');
  const meshes = table('meshes');
  const nodes = table('nodes');
  const scenes = table('scenes');
  const skins = table('skins');
  const animations = table('animations');
  const materials = table('materials');
  const textures = table('textures');
  const images = table('images');
  const cameras = table('cameras');
  const textureSamplers = table('samplers');
  reference('the file', 'default scene', json.scene, scenes.length);

  buffers.forEach((buffer, index) => {
    text(`buffer ${index}`, 'uri', buffer.uri);
    if (!isCount(buffer.byteLength) || buffer.byteLength === 0) {
      findings.push(`buffer ${index} needs a byteLength above zero`);
    }
  });

  const range = (where: string, buffer: unknown, offset: unknown, length: unknown) => {
    reference(where, 'buffer', buffer, buffers.length, true);
    if (!isCount(length) || length === 0) findings.push(`${where} needs a byteLength above zero`);
    const start = offset === undefined ? 0 : offset;
    if (!isCount(start)) findings.push(`${where} has a byteOffset that is not a whole number`);
    const size = isCount(buffer) ? buffers[buffer]?.byteLength : undefined;
    if (isCount(size) && size > 0 && isCount(length) && isCount(start) && start + length > size) {
      const end = start + length;
      findings.push(
        `${where} ends at byte ${end}, beyond the ${size} bytes of buffer ${String(buffer)}`,
      );
    }
  };
  views.forEach((view, index) => {
    const where = `buffer view ${index}`;
    range(where, view.buffer, view.byteOffset, view.byteLength);
    if (view.byteStride !== undefined && !isStride(view.byteStride)) {
      findings.push(`${where} has a byteStride that is not a whole number above zero`);
    }
    object(where, 'extensions', view.extensions);
    const compressed = isEntry(view.extensions)
      ? view.extensions.EXT_meshopt_compression
      : undefined;
    object(where, 'EXT_meshopt_compression', compressed);
    if (isEntry(compressed)) {
      const { buffer, byteOffset, byteLength } = compressed;
      range(`${where} (compressed data)`, buffer, byteOffset, byteLength);
      checkCompressedView(where, view, compressed, findings);
    }
  });

  accessors.forEach((accessor, index) => {
    const where = `accessor ${index}`;
    if (!isCount(accessor.count) || accessor.count === 0) {
      findings.push(`${where} needs a count above zero`);
    }
    const component = COMPONENT_BYTES.get(accessor.componentType as number);
    const components = TYPE_COMPONENTS.get(accessor.type as string);
    if (!component) findings.push(`${where} needs a valid componentType`);
    if (!components) findings.push(`${where} needs a valid type`);
    if (accessor.normalized !== undefined && typeof accessor.normalized !== 'boolean') {
      findings.push(`${where}: normalized must be true or false`);
    }
    if (accessor.sparse !== undefined) {
      findings.push(`${where} uses sparse storage, which this pipeline does not support`);
    }
    const wholeOffset = accessor.byteOffset === undefined || isCount(accessor.byteOffset);
    if (!wholeOffset) findings.push(`${where} has a byteOffset that is not a whole number`);
    reference(where, 'buffer view', accessor.bufferView, views.length);
    const view = isCount(accessor.bufferView) ? views[accessor.bufferView] : undefined;
    if (!view || !component || !components) return;
    if (!isCount(accessor.count) || accessor.count === 0) return;
    if (!isCount(view.byteLength) || view.byteLength === 0) return;
    const element = component * components;
    const stride = isStride(view.byteStride) ? view.byteStride : element;
    const offset = isCount(accessor.byteOffset) ? accessor.byteOffset : 0;
    const end = offset + (accessor.count - 1) * stride + element;
    if (end > view.byteLength) {
      findings.push(
        `${where} needs ${end} bytes of buffer view ${accessor.bufferView}, which has ${view.byteLength}`,
      );
    }
  });

  /** Every attribute of a primitive, or of one of its morph targets, names an accessor that exists. */
  const semantics = (where: string, attributes: Entry) => {
    for (const [semantic, accessor] of Object.entries(attributes)) {
      reference(where, `${semantic} accessor`, accessor, accessors.length, true);
    }
  };

  meshes.forEach((mesh, index) => {
    text(`mesh ${index}`, 'name', mesh.name);
    const primitives: unknown[] = Array.isArray(mesh.primitives) ? mesh.primitives : [];
    if (primitives.length === 0) findings.push(`mesh ${index} needs at least one primitive`);
    primitives.forEach((primitive, at) => {
      const where = `mesh ${index} primitive ${at}`;
      if (!isEntry(primitive)) {
        findings.push(`${where} must be an object`);
        return;
      }
      if (!isEntry(primitive.attributes)) findings.push(`${where} has no attributes`);
      else semantics(where, primitive.attributes);
      reference(where, 'index accessor', primitive.indices, accessors.length);
      reference(where, 'material', primitive.material, materials.length);
      if (primitive.targets !== undefined) {
        if (!Array.isArray(primitive.targets)) findings.push(`${where}: targets must be a list`);
        else {
          primitive.targets.forEach((target: unknown, position) => {
            const place = `${where} target ${position}`;
            if (isEntry(target)) semantics(place, target);
            else findings.push(`${place} must be an object`);
          });
        }
      }
    });
  });

  nodes.forEach((node, index) => {
    const where = `node ${index}`;
    text(where, 'name', node.name);
    list(where, 'children', node.children, nodes.length, 'child');
    reference(where, 'mesh', node.mesh, meshes.length);
    reference(where, 'skin', node.skin, skins.length);
    reference(where, 'camera', node.camera, cameras.length);
    numbers(where, 'matrix', node.matrix, 16);
    numbers(where, 'translation', node.translation, 3);
    numbers(where, 'rotation', node.rotation, 4);
    numbers(where, 'scale', node.scale, 3);
  });
  scenes.forEach((scene, index) => {
    list(`scene ${index}`, 'nodes', scene.nodes, nodes.length, 'node');
  });
  skins.forEach((skin, index) => {
    const where = `skin ${index}`;
    if (skin.joints === undefined) findings.push(`${where}: joints is missing`);
    list(where, 'joints', skin.joints, nodes.length, 'joint');
    reference(where, 'inverse bind matrices accessor', skin.inverseBindMatrices, accessors.length);
  });
  checkHierarchy(nodes, findings);

  animations.forEach((animation, index) => {
    const where = `animation ${index}`;
    if (!Array.isArray(animation.samplers)) findings.push(`${where}: samplers must be a list`);
    if (!Array.isArray(animation.channels)) findings.push(`${where}: channels must be a list`);
    const samplers: unknown[] = Array.isArray(animation.samplers) ? animation.samplers : [];
    samplers.forEach((sampler, at) => {
      const place = `${where} sampler ${at}`;
      if (!isEntry(sampler)) {
        findings.push(`${place} must be an object`);
        return;
      }
      reference(place, 'input accessor', sampler.input, accessors.length, true);
      reference(place, 'output accessor', sampler.output, accessors.length, true);
    });
    const channels: unknown[] = Array.isArray(animation.channels) ? animation.channels : [];
    channels.forEach((channel, at) => {
      const place = `${where} channel ${at}`;
      if (!isEntry(channel)) {
        findings.push(`${place} must be an object`);
        return;
      }
      reference(place, 'sampler', channel.sampler, samplers.length, true);
      if (channel.target === undefined) findings.push(`${place}: target is missing`);
      object(place, 'target', channel.target);
      if (isEntry(channel.target)) {
        reference(place, 'target node', channel.target.node, nodes.length);
        const path = channel.target.path;
        if (typeof path !== 'string' || !ANIMATION_PATHS.includes(path)) {
          findings.push(`${place}: target path must be translation, rotation, scale or weights`);
        }
      }
    });
  });

  const textureOf = (where: string, info: unknown) => {
    object(where, 'texture reference', info);
    if (isEntry(info)) reference(where, 'texture', info.index, textures.length, true);
  };
  materials.forEach((material, index) => {
    const where = `material ${index}`;
    text(where, 'name', material.name);
    object(where, 'pbrMetallicRoughness', material.pbrMetallicRoughness);
    object(where, 'extensions', material.extensions);
    const pbr = isEntry(material.pbrMetallicRoughness) ? material.pbrMetallicRoughness : {};
    const tint = isEntry(material.extensions)
      ? material.extensions.STANSWORLD_tint_mask
      : undefined;
    textureOf(`${where} base colour`, pbr.baseColorTexture);
    textureOf(`${where} metallic roughness`, pbr.metallicRoughnessTexture);
    textureOf(`${where} normal`, material.normalTexture);
    textureOf(`${where} occlusion`, material.occlusionTexture);
    textureOf(`${where} emissive`, material.emissiveTexture);
    object(where, 'tint mask', tint);
    textureOf(`${where} tint mask`, isEntry(tint) ? tint.tintMaskTexture : undefined);
  });
  textures.forEach((texture, index) => {
    const where = `texture ${index}`;
    object(where, 'extensions', texture.extensions);
    const basisu = isEntry(texture.extensions) ? texture.extensions.KHR_texture_basisu : undefined;
    object(where, 'KHR_texture_basisu', basisu);
    reference(where, 'image', isEntry(basisu) ? basisu.source : undefined, images.length);
    reference(where, 'fallback image', texture.source, images.length);
    reference(where, 'sampler', texture.sampler, textureSamplers.length);
  });
  images.forEach((image, index) => {
    const where = `image ${index}`;
    text(where, 'uri', image.uri);
    text(where, 'mimeType', image.mimeType);
    reference(where, 'buffer view', image.bufferView, views.length);
  });

  if (findings.length <= MAX_FINDINGS) return findings;
  const more = findings.length - MAX_FINDINGS;
  return [
    ...findings.slice(0, MAX_FINDINGS),
    `... and ${more} more finding${more === 1 ? '' : 's'} of this kind`,
  ];
}

/**
 * The rules of EXT_meshopt_compression on one view: what the decoder needs to read the data (a
 * count, a stride, a mode, a filter that exists) and what the view that stands for the decoded
 * bytes has to be (the same stride, count times stride long). The rules of a mode are judged only
 * when the fields they read are valid, so one mistake is one finding.
 */
function checkCompressedView(
  where: string,
  view: Entry,
  compressed: Entry,
  findings: string[],
): void {
  const place = `${where} (compressed data)`;
  const { count, byteStride, mode, filter } = compressed;
  const validCount = isCount(count) && count > 0;
  const validStride = isCount(byteStride) && byteStride > 0;
  const validMode = typeof mode === 'string' && MESHOPT_MODES.includes(mode);
  const validFilter =
    filter === undefined || (typeof filter === 'string' && MESHOPT_FILTERS.includes(filter));
  if (!validCount) findings.push(`${place} needs a count above zero`);
  if (!validStride) findings.push(`${place} needs a byteStride above zero`);
  if (!validMode) findings.push(`${place} needs a mode of ATTRIBUTES, TRIANGLES or INDICES`);
  if (!validFilter) {
    findings.push(`${place} has a filter that is not NONE, OCTAHEDRAL, QUATERNION or EXPONENTIAL`);
  }

  if (validCount && validStride) {
    if (isStride(view.byteStride) && view.byteStride !== byteStride) {
      findings.push(
        `${where}: byteStride ${String(view.byteStride)} differs from the ${byteStride} of its compressed data`,
      );
    }
    const decoded = count * byteStride;
    if (isCount(view.byteLength) && view.byteLength > 0 && view.byteLength !== decoded) {
      findings.push(
        `${where}: byteLength ${view.byteLength} must be count ${count} times byteStride ${byteStride} (${decoded} bytes)`,
      );
    }
  }

  if (!validMode || !validStride) return;
  if (mode === 'ATTRIBUTES') {
    if (byteStride % 4 !== 0 || byteStride > 256) {
      findings.push(
        `${place}: byteStride ${byteStride} must be a multiple of 4 and at most 256 for ATTRIBUTES`,
      );
    }
    if (filter === 'OCTAHEDRAL' && byteStride !== 4 && byteStride !== 8) {
      findings.push(`${place}: byteStride ${byteStride} must be 4 or 8 for the OCTAHEDRAL filter`);
    }
    if (filter === 'QUATERNION' && byteStride !== 8) {
      findings.push(`${place}: byteStride ${byteStride} must be 8 for the QUATERNION filter`);
    }
    return;
  }
  if (byteStride !== 2 && byteStride !== 4) {
    findings.push(`${place}: byteStride ${byteStride} must be 2 or 4 for ${mode}`);
  }
  if (mode === 'TRIANGLES' && validCount && count % 3 !== 0) {
    findings.push(`${place}: count ${count} must be a multiple of 3 for TRIANGLES`);
  }
  if (validFilter && filter !== undefined && filter !== 'NONE') {
    findings.push(`${place}: filter ${String(filter)} only applies to ATTRIBUTES`);
  }
}

/** The nodes form disjoint trees: one parent at most, and nobody is its own ancestor. */
function checkHierarchy(nodes: Entry[], findings: string[]): void {
  const childrenOf = (index: number): number[] => {
    const children = nodes[index].children;
    if (!Array.isArray(children)) return [];
    return children.filter((child): child is number => isCount(child) && child < nodes.length);
  };
  const parents = new Array<number>(nodes.length).fill(0);
  for (let index = 0; index < nodes.length; index++) {
    for (const child of new Set(childrenOf(index))) parents[child]++;
  }
  parents.forEach((count, index) => {
    if (count > 1) findings.push(`node ${index} has ${count} parents`);
  });

  // 0 = not visited, 1 = on the current path, 2 = finished; an explicit stack, so a long chain cannot overflow.
  const state = new Uint8Array(nodes.length);
  for (let start = 0; start < nodes.length; start++) {
    if (state[start] !== 0) continue;
    state[start] = 1;
    const stack = [{ node: start, next: 0, children: childrenOf(start) }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.next === top.children.length) {
        state[top.node] = 2;
        stack.pop();
        continue;
      }
      const child = top.children[top.next++];
      if (state[child] === 1) {
        findings.push(`node ${child} is its own ancestor (the node hierarchy has a cycle)`);
      } else if (state[child] === 0) {
        state[child] = 1;
        stack.push({ node: child, next: 0, children: childrenOf(child) });
      }
    }
  }
}
