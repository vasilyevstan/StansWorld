// Seed lists for the server-side name blocklist. This is a starting point, not a complete or
// final moderation policy: edit and extend it here; matching is by folded substring.

// Names that pretend to be the game or its operators.
export const IMPERSONATION_WORDS: readonly string[] = [
  'admin',
  'moderator',
  'staff',
  'official',
  'system',
];

// A handful of common mild English profanities.
export const PROFANITY_WORDS: readonly string[] = [
  'fuck',
  'shit',
  'bitch',
  'bastard',
  'asshole',
  'piss',
  'wanker',
];

export const DEFAULT_BLOCKLIST: readonly string[] = [...IMPERSONATION_WORDS, ...PROFANITY_WORDS];
