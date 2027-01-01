import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import { StansworldTintMask } from './tintMask';

/**
 * The reader and writer of every pack: all Khronos extensions, the pipeline's own tint mask and
 * the meshopt codecs. The optimiser writes with it and the checker reads with it, so what the
 * build produces is judged by the tool that made it.
 */
export async function createIO(): Promise<NodeIO> {
  await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready]);
  return new NodeIO()
    .registerExtensions([...ALL_EXTENSIONS, StansworldTintMask])
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
}
