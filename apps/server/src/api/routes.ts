import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  decodeAppearance,
  encodeAppearance,
  type Catalog,
  type NameFilter,
} from '@stansworld/characters';
import { APPEARANCE_BYTES, WORLD_SIZE_M } from '@stansworld/protocol';
import type { Clock } from '../clock';
import {
  hashToken,
  identityCookie,
  isOriginAllowed,
  issueToken,
  playerKey,
  readIdentityToken,
} from '../identity';
import type { Limiters } from '../rateLimit';
import {
  CharacterState,
  THUMB_MAX_BYTES,
  type PlayerRow,
  type SpawnFor,
  type Store,
} from '../store';
import { HttpError, readBody, readJsonObject, requireContentType, sendJson } from './http';
import { checkWebp, matchesEtag, thumbEtag } from './thumb';
import { characterJson, isGone } from './view';

export interface WorldInfo {
  seed: number;
  worldHash: number;
}

export interface ApiDeps {
  store: Store;
  clock: Clock;
  worldInfo: () => WorldInfo;
  catalog: Catalog;
  nameFilter: NameFilter;
  allowedOrigins: ReadonlySet<string>;
  ttlMs: number;
  limiters: Limiters;
  spawn: SpawnFor;
  log: (message: string) => void;
  // Called after a character was created, edited or deleted, so the room can tell viewers.
  onCharacterChanged?: (id: number) => void;
}

// Deterministic ring of 2-4 m around the landing capsule, derived from the character id.
export const CAPSULE = { x: WORLD_SIZE_M / 2, z: WORLD_SIZE_M / 2 };
export const defaultSpawn: SpawnFor = (id) => {
  const angle = (id * 2.399963229728653) % (2 * Math.PI);
  const radius = 2 + 2 * ((id * 0.6180339887498949) % 1);
  return {
    x: CAPSULE.x + Math.cos(angle) * radius,
    z: CAPSULE.z + Math.sin(angle) * radius,
    heading: id % 256,
  };
};

const ID_PATTERN = /^[1-9]\d{0,14}$/;
const APPEARANCE_TEXT = /^[A-Za-z0-9_-]{32}$/;

const fail = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  new HttpError(status, code, extra);

function methodNotAllowed(...allowed: string[]): HttpError {
  return new HttpError(405, 'method_not_allowed', {}, { allow: allowed.join(', ') });
}

function findPlayer(req: IncomingMessage, deps: ApiDeps): PlayerRow | undefined {
  const token = readIdentityToken(req.headers.cookie);
  const hash = token === undefined ? undefined : hashToken(token);
  return hash && deps.store.getPlayer(hash);
}

function requirePlayer(req: IncomingMessage, deps: ApiDeps): PlayerRow {
  const player = findPlayer(req, deps);
  if (!player) throw fail(401, 'no_identity');
  return player;
}

// Every HTTP write: Origin first, then identity.
function requireWriter(req: IncomingMessage, deps: ApiDeps): PlayerRow {
  if (!isOriginAllowed(req.headers.origin, deps.allowedOrigins))
    throw fail(403, 'origin_not_allowed');
  return requirePlayer(req, deps);
}

// Your own, not-yet-expired character, else 404: a foreign id answers like a missing one.
function ownedCharacter(player: PlayerRow, id: number, deps: ApiDeps) {
  const row = deps.store.getCharacter(id);
  if (
    !row ||
    Buffer.compare(row.playerId, player.id) !== 0 ||
    isGone(row, deps.clock.now(), deps.ttlMs)
  ) {
    throw fail(404, 'not_found');
  }
  return row;
}

function parseName(value: unknown, deps: ApiDeps): string {
  if (typeof value !== 'string')
    throw fail(400, 'bad_request', { detail: 'name must be a string' });
  const result = deps.nameFilter.validate(value);
  if (!result.ok) throw fail(422, 'invalid_name', { problem: result.problem });
  return result.name;
}

function parseAppearance(value: unknown, deps: ApiDeps): Uint8Array {
  if (typeof value !== 'string') {
    throw fail(400, 'bad_request', { detail: 'appearance must be a base64url string' });
  }
  const bytes = APPEARANCE_TEXT.test(value) ? Buffer.from(value, 'base64url') : undefined;
  if (bytes?.length !== APPEARANCE_BYTES || bytes.toString('base64url') !== value) {
    throw fail(422, 'invalid_appearance', { reason: 'length' });
  }
  const result = decodeAppearance(deps.catalog, Uint8Array.from(bytes));
  if (!result.ok) throw fail(422, 'invalid_appearance', { reason: result.reason });
  return encodeAppearance(result.appearance);
}

function parseId(text: string): number {
  if (!ID_PATTERN.test(text)) throw fail(404, 'not_found');
  return Number(text);
}

function me(req: IncomingMessage, res: ServerResponse, deps: ApiDeps): void {
  const headers: Record<string, string> = {};
  let player = findPlayer(req, deps);
  if (player) {
    deps.store.touchPlayer(player.id);
  } else {
    const token = issueToken();
    player = deps.store.createPlayer(hashToken(token)!);
    headers['set-cookie'] = identityCookie(token);
  }
  const now = deps.clock.now();
  const { seed, worldHash } = deps.worldInfo();
  sendJson(
    res,
    200,
    {
      player: { createdAt: player.createdAt },
      characters: deps.store
        .listCharacters(player.id)
        .filter((row) => !isGone(row, now, deps.ttlMs))
        .map((row) => characterJson(row, deps.catalog, deps.ttlMs)),
      seed,
      worldHash,
      epochMs: deps.store.worldEpochMs,
      serverTimeMs: now,
    },
    headers,
  );
}

// A failing listener must never turn a saved write into an error answer.
function changed(deps: ApiDeps, id: number): void {
  try {
    deps.onCharacterChanged?.(id);
  } catch (error) {
    try {
      deps.log(`api: onCharacterChanged(${id}) failed: ${String(error)}`);
    } catch {
      // the diagnostic is best effort: the write is already committed
    }
  }
}

async function createCharacter(req: IncomingMessage, res: ServerResponse, deps: ApiDeps) {
  const player = requireWriter(req, deps);
  const body = await readJsonObject(req, ['name', 'appearance']);
  const name = parseName(body.name, deps);
  const appearance = parseAppearance(body.appearance, deps);
  const wall = deps.clock.now();
  const bucket = deps.limiters.create.bucket(playerKey(player.id), wall);
  if (!bucket.tryTake(1, wall)) {
    throw fail(429, 'rate_limited', { retryAfterMs: bucket.retryAfterMs(1, wall) });
  }
  const row = deps.store.createCharacter({
    playerId: player.id,
    name,
    appearance,
    spawn: deps.spawn,
  });
  changed(deps, row.id);
  sendJson(res, 201, characterJson(row, deps.catalog, deps.ttlMs));
}

async function editCharacter(req: IncomingMessage, res: ServerResponse, id: number, deps: ApiDeps) {
  const player = requireWriter(req, deps);
  const early = ownedCharacter(player, id, deps);
  if (early.state !== CharacterState.asleep) throw fail(409, 'not_asleep');
  const body = await readJsonObject(req, ['name', 'appearance']);
  if (body.name === undefined && body.appearance === undefined) {
    throw fail(400, 'bad_request', { detail: 'nothing to change' });
  }
  const name = body.name === undefined ? undefined : parseName(body.name, deps);
  const appearance =
    body.appearance === undefined ? undefined : parseAppearance(body.appearance, deps);

  // The body read awaited: everything from here to the write runs synchronously on a fresh row, so
  // an expiry or a wake that happened meanwhile is seen.
  const current = ownedCharacter(player, id, deps);
  if (current.state !== CharacterState.asleep) throw fail(409, 'not_asleep');
  const renames = name !== undefined && name !== current.name;
  const relooks = appearance !== undefined && Buffer.compare(appearance, current.appearance) !== 0;

  // Check both buckets before spending either, so a refusal consumes nothing.
  const key = playerKey(player.id);
  const mono = deps.clock.monotonic();
  const appearanceBucket = deps.limiters.appearance.bucket(key, mono);
  const renameBucket = deps.limiters.rename.bucket(key, mono);
  const blocked = [
    relooks && !appearanceBucket.canTake(1, mono) ? appearanceBucket.retryAfterMs(1, mono) : 0,
    renames && !renameBucket.canTake(1, mono) ? renameBucket.retryAfterMs(1, mono) : 0,
  ];
  if (blocked.some((ms) => ms > 0)) {
    throw fail(429, 'rate_limited', { retryAfterMs: Math.max(...blocked) });
  }
  if (relooks) appearanceBucket.tryTake(1, mono);
  if (renames) renameBucket.tryTake(1, mono);

  // Editing an asleep character in the roster never touches last_active_at.
  const row = deps.store.updateCharacter(id, { name, appearance });
  if (!row) throw fail(404, 'not_found');
  changed(deps, id);
  sendJson(res, 200, characterJson(row, deps.catalog, deps.ttlMs));
}

function deleteCharacter(req: IncomingMessage, res: ServerResponse, id: number, deps: ApiDeps) {
  const player = requireWriter(req, deps);
  ownedCharacter(player, id, deps);
  const result = deps.store.deleteAsleepCharacter(player.id, id);
  if (result === 'not_found') throw fail(404, 'not_found');
  if (result === 'awake') throw fail(409, 'not_asleep');
  changed(deps, id);
  res.writeHead(204, { 'cache-control': 'no-store' });
  res.end();
}

async function putThumb(req: IncomingMessage, res: ServerResponse, id: number, deps: ApiDeps) {
  const player = requireWriter(req, deps);
  ownedCharacter(player, id, deps);
  requireContentType(req, 'image/webp');
  const webp = Uint8Array.from(await readBody(req, THUMB_MAX_BYTES));
  const problem = checkWebp(webp);
  if (problem) throw fail(problem === 'too_large' ? 413 : 415, 'invalid_thumbnail', { problem });
  ownedCharacter(player, id, deps); // fresh re-check after the awaited body
  if (!deps.store.putThumb(id, webp)) throw fail(404, 'not_found');
  sendJson(res, 200, { ok: true });
}

function getThumb(req: IncomingMessage, res: ServerResponse, id: number, deps: ApiDeps) {
  const player = requirePlayer(req, deps);
  const row = ownedCharacter(player, id, deps);
  const webp = deps.store.getThumb(id);
  if (!webp) throw fail(404, 'not_found');
  const etag = thumbEtag(row.revision, webp);
  const headers = {
    etag,
    'cache-control': 'private, no-cache',
    'x-content-type-options': 'nosniff',
  };
  if (matchesEtag(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, 'content-type': 'image/webp', 'content-length': webp.length });
  res.end(req.method === 'HEAD' ? undefined : webp);
}

// Returns false when the path is not an API path this module owns.
export async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: ApiDeps,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  try {
    if (path === '/api/me') {
      if (method !== 'GET') throw methodNotAllowed('GET');
      me(req, res, deps);
      return true;
    }
    if (path === '/api/characters') {
      if (method !== 'POST') throw methodNotAllowed('POST');
      await createCharacter(req, res, deps);
      return true;
    }
    const match = /^\/api\/characters\/([^/]+)(\/thumb)?$/.exec(path);
    if (!match) return false;
    if (match[2]) {
      if (method === 'PUT') await putThumb(req, res, parseId(match[1]), deps);
      else if (method === 'GET' || method === 'HEAD') getThumb(req, res, parseId(match[1]), deps);
      else throw methodNotAllowed('GET, HEAD, PUT');
    } else if (method === 'PATCH') await editCharacter(req, res, parseId(match[1]), deps);
    else if (method === 'DELETE') deleteCharacter(req, res, parseId(match[1]), deps);
    else throw methodNotAllowed('PATCH, DELETE');
    return true;
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(res, error.status, { error: error.code, ...error.extra }, error.headers);
    } else {
      try {
        deps.log(
          `api error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        );
      } catch {
        // a throwing logger must not change the answer
      }
      sendJson(res, 500, { error: 'internal' });
    }
    return true;
  }
}
