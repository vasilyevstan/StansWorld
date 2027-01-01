export interface ServerConfig {
  host: string;
  port: number;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3400;

export function readConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return { host: env.HOST?.trim() || DEFAULT_HOST, port: readPort(env.PORT) };
}

function readPort(value: string | undefined): number {
  const text = value?.trim();
  if (!text) return DEFAULT_PORT;
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer from 1 to 65535, got "${text}"`);
  }
  return port;
}
