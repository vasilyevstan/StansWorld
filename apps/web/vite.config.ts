import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '../..', '');
  const host = env.HOST?.trim() || '127.0.0.1';
  const serverHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const target = `http://${serverHost}:${env.PORT || 3400}`;
  return {
    server: {
      host,
      port: Number(env.WEB_PORT || 5400),
      strictPort: true,
      proxy: { '/api': target, '/ws': { target, ws: true } },
    },
    build: { outDir: '../../dist/web', emptyOutDir: true },
  };
});
