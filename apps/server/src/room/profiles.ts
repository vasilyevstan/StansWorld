import { encodeAppearance, renderableAppearance, type Catalog } from '@stansworld/characters';
import { encodeServerFrame, type ServerMessage } from '@stansworld/protocol';
import type { CharacterRow } from '../store';

export type ProfileMessage = Extract<ServerMessage, { type: 'PROFILE' }>;

// Builds the PROFILE of a stored row, or nothing when the wire cannot carry it (a revision or id
// above the varint range, a name or look the codec refuses). The trial encoding is the same one the
// session will do, so a message this returns never makes a delivery throw. A row that cannot be
// carried is logged once per character and revision; nothing here ever throws.
export function createProfileBuilder(
  catalog: Catalog,
  log: (message: string) => void,
): (row: CharacterRow) => ProfileMessage | undefined {
  const reported = new Set<string>();
  return (row) => {
    try {
      const message: ProfileMessage = {
        type: 'PROFILE',
        id: row.id,
        revision: row.revision,
        name: row.name,
        appearance: encodeAppearance(renderableAppearance(catalog, row.appearance)),
      };
      encodeServerFrame([message]);
      return message;
    } catch {
      const key = `${row.id}:${row.revision}`;
      if (!reported.has(key)) {
        reported.add(key);
        log(
          `room: profile of character ${row.id} (revision ${row.revision}) cannot be encoded and is not sent`,
        );
      }
      return undefined;
    }
  };
}
