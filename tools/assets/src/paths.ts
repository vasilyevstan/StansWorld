import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const runtimeAssetsDir = path.join(repoRoot, 'apps/web/public/assets');
export const ktxInstallDir = path.join(repoRoot, '.tools/ktx-4.4.2');
