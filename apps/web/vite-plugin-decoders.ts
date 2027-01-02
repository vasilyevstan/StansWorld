import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Plugin } from 'vite';

const FILES = ['basis_transcoder.js', 'basis_transcoder.wasm'] as const;
const PREFIX = 'decoders/basis/';

// Serves the KTX2 transcoder (Three.js's copy) at `<base>decoders/basis/` in development and
// preview, and writes the same bytes into the production build. It is fetched only when the
// character runtime loads its first texture.
export function basisDecoders(): Plugin {
  const dir = join(
    dirname(createRequire(import.meta.url).resolve('three')),
    '../examples/jsm/libs/basis',
  );
  let base = '/';
  const type = (name: string): string =>
    name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript';
  const serve = (
    req: { url?: string },
    res: {
      setHeader(k: string, v: string): void;
      end(b: Buffer): void;
      statusCode: number;
    },
    next: () => void,
  ): void => {
    const path = (req.url ?? '').split('?')[0];
    const name = FILES.find((f) => path === `${base}${PREFIX}${f}`);
    if (!name) return next();
    res.setHeader('Content-Type', type(name));
    res.end(readFileSync(join(dir, name)));
  };
  return {
    name: 'stansworld-basis-decoders',
    configResolved(config) {
      base = config.base;
    },
    configureServer(server) {
      server.middlewares.use(serve);
    },
    configurePreviewServer(server) {
      server.middlewares.use(serve);
    },
    generateBundle() {
      for (const name of FILES)
        this.emitFile({
          type: 'asset',
          fileName: `${PREFIX}${name}`,
          source: readFileSync(join(dir, name)),
        });
    },
  };
}
