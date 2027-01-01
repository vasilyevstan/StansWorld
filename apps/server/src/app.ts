import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createNameFilter, type Catalog, type NameFilter } from '@stansworld/characters';
import { PROTOCOL_VERSION } from '@stansworld/protocol';
import { defaultSpawn, handleApi, type ApiDeps, type WorldInfo } from './api/routes';
import { sendJson } from './api/http';
import type { Clock } from './clock';
import { normaliseOrigins } from './identity';
import { createLimiters, type Limiters } from './rateLimit';
import type { SpawnFor, Store } from './store';

export interface AppDeps {
  store: Store;
  clock: Clock;
  worldInfo: () => WorldInfo;
  catalog: Catalog;
  allowedOrigins: readonly string[];
  ttlMs: number;
  nameFilter?: NameFilter;
  // Shared with the WebSocket layer so HTTP and socket edits draw on the same buckets.
  limiters?: Limiters;
  spawn?: SpawnFor;
  onCharacterChanged?: (id: number) => void;
  log?: (message: string) => void;
}

function health(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD' });
    return;
  }
  sendJson(res, 200, { ok: true, service: 'stansworld', protocolVersion: PROTOCOL_VERSION });
}

// Without dependencies only /api/health is served (the M0 behaviour).
export function createApp(deps?: AppDeps): Server {
  const api: ApiDeps | undefined = deps && {
    store: deps.store,
    clock: deps.clock,
    worldInfo: deps.worldInfo,
    catalog: deps.catalog,
    nameFilter: deps.nameFilter ?? createNameFilter(),
    allowedOrigins: normaliseOrigins(deps.allowedOrigins),
    ttlMs: deps.ttlMs,
    limiters: deps.limiters ?? createLimiters(),
    spawn: deps.spawn ?? defaultSpawn,
    onCharacterChanged: deps.onCharacterChanged,
    log: deps.log ?? console.log,
  };
  return createServer((req, res) => {
    let path: string;
    try {
      path = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }
    if (path === '/api/health') {
      health(req, res);
      return;
    }
    void (async () => {
      if (!api || !(await handleApi(req, res, path, api))) {
        sendJson(res, 404, { error: 'not_found' });
      }
    })().catch(() => {
      // Whatever failed, the request must end: answer 500 if nothing was sent, else cut it.
      try {
        if (res.headersSent) res.destroy();
        else sendJson(res, 500, { error: 'internal' });
      } catch {
        res.destroy();
      }
    });
  });
}
