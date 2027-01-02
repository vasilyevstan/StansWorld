import { defineConfig, loadEnv } from 'vite';
import { basisDecoders } from './vite-plugin-decoders';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '../..', '');
  const host = env.HOST?.trim() || '127.0.0.1';
  const serverHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const target = `http://${serverHost}:${env.PORT || 3400}`;
  return {
    plugins: [basisDecoders()],
    server: {
      host,
      port: Number(env.WEB_PORT || 5400),
      strictPort: true,
      fs: {
        deny: [
          // Vite 8.4.6's defaults, repeated because setting deny replaces them (a test guards drift).
          '.env',
          '.env.*',
          '*.{crt,pem,key,p12,pfx,cer,der}',
          '.npmrc',
          '.yarnrc.yml',
          '**/.git/**',
          // The SQLite database, its -wal/-shm sidecars and migration backups.
          '**/data/**',
          '**/*.sqlite*',
        ],
      },
      proxy: { '/api': target, '/ws': { target, ws: true } },
    },
    // The scene's chunk (Three.js) is large by nature and loads after the title; the entry stays small.
    build: { outDir: '../../dist/web', emptyOutDir: true, chunkSizeWarningLimit: 700 },
    // `vite preview` serves the production build for the e2e check; same proxy as the dev server.
    preview: {
      host,
      strictPort: true,
      proxy: { '/api': target, '/ws': { target, ws: true } },
    },
  };
});
