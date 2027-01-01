import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemClock } from './clock';
import { compose } from './compose';
import { readConfig } from './config';

const config = readConfig();
const { host, port } = config;

const dataDir = process.env.DATA_DIR?.trim()
  ? resolve(process.env.DATA_DIR)
  : resolve(dirname(fileURLToPath(import.meta.url)), '../../../data');
mkdirSync(dataDir, { recursive: true });
const { server, stop } = compose({
  config,
  clock: systemClock,
  dbPath: resolve(dataDir, 'stansworld.sqlite'),
});

server.listen(port, host, () => {
  console.log(`stansworld server listening on http://${host}:${port}`);
});

function shutdown(signal: string): void {
  console.log(`${signal}: shutting down`);
  void stop().then(() => process.exit(0));
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
