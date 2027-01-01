export type WorldErrorCode =
  'bad_argument' | 'bad_length' | 'bad_magic' | 'bad_value' | 'no_walkable';

// The one error the world package throws for malformed binary data and invalid arguments.
// MOVE inputs are the exception: they throw the protocol's own ProtocolError, as the codec does.
export class WorldError extends Error {
  readonly code: WorldErrorCode;
  constructor(code: WorldErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'WorldError';
    this.code = code;
  }
}
