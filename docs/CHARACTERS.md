# Characters

Status: name validation exists in `packages/characters`. The catalogue, appearance code and
validator arrive in M2; the art in M1, M3 and M5.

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
