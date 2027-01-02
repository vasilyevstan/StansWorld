export type CharacterErrorCode =
  | 'missing-band'
  | 'skin-mismatch'
  | 'empty-clip'
  | 'unknown-alpha'
  | 'missing-tint-mask'
  | 'unknown-part'
  | 'unknown-clip'
  | 'unknown-format'
  | 'attribute-mismatch'
  | 'material-mismatch'
  | 'bad-pack'
  | 'disposed';

// Every failure of the runtime is one of these, so a caller can tell a bad pack from a bug.
export class CharacterRuntimeError extends Error {
  constructor(
    readonly code: CharacterErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CharacterRuntimeError';
  }
}
