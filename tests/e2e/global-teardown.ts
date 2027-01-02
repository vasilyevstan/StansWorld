import { fileURLToPath } from 'node:url';
import { removeOwnedE2eDir } from './owned-dir';

export default function globalTeardown(): void {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  removeOwnedE2eDir(process.env.SW_E2E_DATA, root, (line) => console.warn(line));
}
