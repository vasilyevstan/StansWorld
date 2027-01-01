# Characters

Status: name validation and the catalogue data exist in `packages/characters`. The appearance codec
and validator arrive in M2; the art in M1, M3 and M5.

## Names

`validateName` returns the canonical name or the first problem found:

- NFKC-normalised and trimmed.
- 2 to 16 Unicode code points **and** at most 32 UTF-8 bytes, so a name in any alphabet fits if it is
  short enough (16 ASCII letters pass; 11 three-byte letters do not).
- Letters, digits, spaces, hyphens and apostrophes. A name starts with a letter or digit, and
  combining marks are allowed only directly after a letter or digit.
- No repeated spaces; they are refused, not collapsed.

The server applies a blocklist on top, and names are not unique.

## Archetypes (design)

Nine archetypes, each in a male and a female body on one shared skeleton: Small Cosmonaut, Robot,
Explorer, Critter, Scout, Relic Hunter, Scientist, Soldier and Professor. Every character is
1.20 m tall (toy-like proportions). The cosmonaut's glass helmet carries a "SLEEPING" band.

## Customisation (design)

Colour comes from curated palettes: skin, hair and one colourway per garment. Hair has 12 styles.
Clothing slots are top, bottom, outerwear, shoes, headwear, back and accessory. Catalogue ids are
append-only and `0` means none.

The **appearance code** is exactly 24 bytes: byte 0 is the version (bits 1 to 7) and the body
(bit 0); bytes 1 to 4 are archetype, skin, haircut and hair colour; bytes 5 to 11 are the seven
clothing slots; bytes 12 to 18 are their colourways; bytes 19 to 23 are reserved and must be zero.

## Catalogue (`packages/characters/catalog.json`)

The catalogue is the contract between Blender and the game: the Blender export, the asset gates
(node match, garment fit), the server's appearance validator and the creator UI all read this one
file. Ids are append-only: never renumber or reuse one, only add. Every id is 1 to 255 and is
unique within its table; the tables are ordered by id.

| Key           | Contents                                                                                     |
| ------------- | -------------------------------------------------------------------------------------------- |
| `regions`     | Body regions an item can cover: head, torso, arms, hands, hips, legs, feet.                  |
| `slots`       | The seven clothing slots in appearance-code order; `optional` slots accept id `0` (none).    |
| `skins`       | Skin tones with a `family` (human now; robot finishes and critter fur later) and an `rgb`.   |
| `hairColours` | 16 hair colours.                                                                             |
| `colourways`  | 24 curated triples: `main`, `trim` and `accent` fill a garment's three tint-mask channels.   |
| `archetypes`  | A `skinFamily` and a `preset` that fills every slot; players can change any slot afterwards. |
| `haircuts`    | Styles with `nodes`: a `full` glTF node and, where it exists, a `cropped` variant.           |
| `items`       | Per slot: `id`, `name`, `node`, the body regions it `hides` and its shell `layer`.           |

Rules that the validator and the asset gates enforce:

- Every id in the catalogue maps to exactly one named glTF node, `<slot>_<id>_<name>` with a
  two-digit id (`top_01_cosmonaut_suit`, `hair_12_afro`), and no node in a pack is undeclared.
- A colourway of `0` is valid only for an empty optional slot; a filled slot needs a colourway.
- Shell `layer` orders garments over the body: 1 base garments, 2 outerwear, 3 gear (headwear,
  back, accessories). Each layer sits a small offset above the one below.
- Headwear declares a `hairMode`. With `full` the haircut's `full` node is shown (the glass dome
  leaves hair visible), with `cropped` the haircut must provide a `cropped` node, and with `hidden`
  no hair is shown. Headwear with `sleepBand: true` carries the "SLEEPING" text band.
- Optional `unsupportedHaircuts` on headwear lists extra design exclusions, and `intersections`
  lists the overlaps the fit gate must tolerate, for example `{ "with": "haircut:6", "maxMm": 30 }`
  for a ponytail that leaves through a helmet's rear opening. Any other penetration beyond 2 mm
  fails the fit gate.

Today the catalogue holds what M1 models: the Small Cosmonaut with four haircuts (bald, short,
ponytail, afro), the suit, boots and backpack, a long coat and a field helmet. The last two exist
for the three hard fit pairs (tall afro with the dome, ponytail with a helmet, coat with a
backpack); M3 and M5 append the rest.
