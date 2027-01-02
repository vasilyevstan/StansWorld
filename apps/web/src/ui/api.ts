import {
  COSMONAUT_ARCHETYPE_ID,
  archetypePreset,
  encodeAppearance,
  loadCatalog,
} from '@stansworld/characters';

export interface RosterCharacter {
  id: number;
  name: string;
  state: 'awake' | 'asleep';
  x: number;
  z: number;
  lastActiveAt: number;
  expiresAt: number | null;
}

export interface MeView {
  characters: RosterCharacter[];
  serverTimeMs: number;
}

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// `/api/me`, narrowed to what the title shows. Anything else is a broken server: undefined.
export function parseMe(body: unknown): MeView | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { characters, serverTimeMs } = body as Record<string, unknown>;
  if (!Array.isArray(characters) || !isNumber(serverTimeMs)) return undefined;
  const out: RosterCharacter[] = [];
  for (const row of characters as unknown[]) {
    if (typeof row !== 'object' || row === null) return undefined;
    const c = row as Record<string, unknown>;
    if (
      !isNumber(c.id) ||
      typeof c.name !== 'string' ||
      (c.state !== 'awake' && c.state !== 'asleep') ||
      !isNumber(c.x) ||
      !isNumber(c.z) ||
      !isNumber(c.lastActiveAt) ||
      !(c.expiresAt === null || isNumber(c.expiresAt))
    ) {
      return undefined;
    }
    out.push({
      id: c.id,
      name: c.name,
      state: c.state,
      x: c.x,
      z: c.z,
      lastActiveAt: c.lastActiveAt,
      expiresAt: c.expiresAt,
    });
  }
  return { characters: out, serverTimeMs };
}

const NAME_PROBLEMS: Record<string, string> = {
  length: 'A name has 2 to 16 characters.',
  characters: 'A name uses letters, digits, spaces, hyphens and apostrophes.',
  spaces: 'A name has no double spaces.',
  bytes: 'That name is too long.',
};

// What to tell the player about a refused `POST /api/characters`.
export function describeCreateFailure(status: number, body: unknown): string {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (status === 429) return 'Too many tries — wait a moment.';
  if (status === 422 && b.error === 'invalid_name') {
    return NAME_PROBLEMS[String(b.problem)] ?? 'That name is not allowed.';
  }
  if (status === 422 && b.error === 'invalid_appearance') return 'That look is not allowed.';
  if (status === 409) return 'You cannot add another character.';
  return 'The character could not be created.';
}

// The one look the title offers in this milestone: the male Small Cosmonaut preset (plan 7.3).
export function defaultAppearanceCode(): string {
  const bytes = encodeAppearance(archetypePreset(loadCatalog(), COSMONAUT_ARCHETYPE_ID, 'male'));
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export type CreateResult = { ok: true } | { ok: false; message: string };

export async function createCharacter(fetcher: typeof fetch, name: string): Promise<CreateResult> {
  let res: Response;
  try {
    res = await fetcher('/api/characters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, appearance: defaultAppearanceCode() }),
    });
  } catch {
    return { ok: false, message: 'The server is unreachable.' };
  }
  if (res.ok) return { ok: true };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  return { ok: false, message: describeCreateFailure(res.status, body) };
}

export async function fetchMe(fetcher: typeof fetch): Promise<MeView | undefined> {
  try {
    const res = await fetcher('/api/me', { cache: 'no-store' });
    return res.ok ? parseMe(await res.json()) : undefined;
  } catch {
    return undefined;
  }
}
