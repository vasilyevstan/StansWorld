import { createApp } from './app';
import { readConfig } from './config';

const { host, port } = readConfig();
const server = createApp();

server.listen(port, host, () => {
  console.log(`stansworld server listening on http://${host}:${port}`);
});

function shutdown(signal: string): void {
  console.log(`${signal}: shutting down`);
  server.close(() => process.exit(0));
  server.closeAllConnections();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
