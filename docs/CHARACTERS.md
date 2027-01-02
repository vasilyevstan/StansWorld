# Characters

Status: name validation, the name filter, the catalogue loader and the appearance codec and
validator exist in `packages/characters`; the art arrives in M1, M3 and M5.

## Names

`validateName` returns the canonical name or the first problem found:

- NFKC-normalised and trimmed.
- 2 to 16 Unicode code points **and** at most 32 UTF-8 bytes, so a name in any alphabet fits if it is
  short enough (16 ASCII letters pass; 11 three-byte letters do not).
- Letters, digits, spaces, hyphens and apostrophes. A name starts with a letter or digit, and
  combining marks are allowed only directly after a letter, digit or mark. After NFKC, control,
  format and default-ignorable code points (zero-width, bidi marks, joiners, variation selectors,
  the combining grapheme joiner) are refused.
- No repeated spaces; they are refused, not collapsed.

The server applies a blocklist on top, and names are not unique.

`createNameFilter(words = DEFAULT_BLOCKLIST)` returns `{ isBlocked(name), validate(raw) }`.
`validate` runs `validateName` first (its problems win) and then the blocklist, answering
`{ ok: false, problem: 'blocked' }`. Both the name and each word are folded with `foldName`: NFKC,
lower case, accents stripped, Latin-extended (ı ø đ ł ß æ), Cyrillic and Greek lookalikes and
leetspeak mapped to Latin letters (`@` to a, `0` to o, `1` and `!` to i, `$` and `5` to s and so
on), everything that is not a Unicode letter or digit removed (so Hebrew, Cyrillic and other
non-Latin entries keep their letters and match), and repeated letters collapsed. A name is blocked
when its folded form
contains a folded word, so `4DM-1N` and `aaadmin` match `admin`. The default list
(`packages/characters/src/blocklist.ts`: impersonation words and a few mild profanities) is a
**seed**, not a moderation policy; substring matching also catches innocent names that contain a
word, so extend and prune it as real names show up.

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

### Appearance API (`packages/characters`)

- `loadCatalog()` returns the typed, validated bundled `catalog.json` (`loadCatalog(json)` or
  `parseCatalog(json)` validate any value). A problem throws `CatalogError` with the path of the
  offending entry (`catalog.items.headwear[1].hairMode: ...`). It checks the structure, ids 1 to
  255 ascending and unique, rgb values, node names `<slot>_<id>_<name>` and their uniqueness, region
  and haircut references, `hairMode` on headwear only, `unsupportedHaircuts` on headwear only, the
  v1 optional-slot map (top, bottom and shoes required; outerwear, headwear, back and accessory
  optional), the required Small Cosmonaut fallback (archetype id 1), and that every archetype preset is a valid
  appearance in both bodies.
- `Appearance` is an object with `version`, `body` (`'male'` or `'female'`), `archetype`, `skin`,
  `haircut`, `hairColour`, and `slots` and `colourways` keyed by slot name. `encodeAppearance`
  writes the 24 bytes (version 1; bit 0 is 0 for male and 1 for female). The male Small Cosmonaut
  preset is `020103030301010001010100010100120107000000000000` (golden in `appearance.test.ts`),
  and the female body differs only in the first byte (`03`). `decodeAppearance(catalog, bytes)` is
  the public decoder: it unpacks and validates, so `ok` never means an unknown version or id
  (the structural unpacker is private; `validateAppearance` is an alias).
- `validateAppearance(catalog, bytes)` returns `{ ok: true, appearance }` or
  `{ ok: false, reason, detail }`. The stable reasons, checked in this order: `length`, `reserved`,
  `version`, `body`, `archetype`, `skin` (it must belong to the archetype's `skinFamily`),
  `haircut`, `hair_colour`, `slot` (unknown id, or 0 in a required slot), `colourway` (unknown, 0 on
  a filled slot, or not 0 on an empty one), `hair_mode` (cropped headwear needs a haircut with a
  `cropped` node) and `unsupported_haircut`. `validateAppearanceFields` applies the same rules to an
  `Appearance` object, for the wardrobe draft.
- `archetypePreset(catalog, archetypeId, body)` returns a valid appearance.
  `renderableAppearance(catalog, bytes)` is what to draw for a stored value: itself when valid,
  otherwise its archetype's preset in the same body, or the Small Cosmonaut (archetype 1) when the
  archetype is unknown.

## Rig (draft v0, locked at the end of M1c-5)

One 64-joint humanoid rig serves every archetype (`assets/blender/characters/humanoid_rig.json`; positions
are computed from the bind-pose proportions in `assets/blender/lib/rigspec.py`). Joint ids are stable and
parents come before children. Bind pose is an A-pose (arms 30° off vertical); Z up, the character faces −Y.

| Joints  | What                                             |
| ------- | ------------------------------------------------ |
| j00–j05 | root, pelvis, spine1, spine2, neck, head         |
| j06–j13 | clavicle, upper arm, forearm, hand (left, right) |
| j14–j21 | thigh, shin, foot, toe (left, right)             |
| j22–j25 | eyelids (upper and lower, each eye)              |
| j26–j29 | ear chains (2 per side)                          |
| j30–j33 | tail chain                                       |
| j34–j36 | hair-tail chain                                  |
| j37–j40 | coat-skirt cloth joints                          |
| j41–j42 | antenna chain                                    |
| j43     | cape hinge                                       |
| j44–j63 | fingers: 5 per hand, 2 joints each               |

`lodH` and `lod0` use all 64 joints, `lod1` keeps 40, `lod2` keeps 24 (the table's `lods` and `remap`
give the dropped joints' targets). The frozen per-band sets are in `cosmonaut.rig.json`.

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
- Optional `unsupportedHaircuts` (headwear only; the loader rejects it elsewhere) lists extra
  design exclusions, and `intersections`
  lists the overlaps the fit gate must tolerate, for example `{ "with": "haircut:6", "maxMm": 30 }`
  for a ponytail that leaves through a helmet's rear opening. Any other penetration beyond 2 mm
  fails the fit gate.

Today the catalogue holds what M1 models: the Small Cosmonaut with four haircuts (bald, short,
ponytail, afro), the suit, boots and backpack, a long coat and a field helmet. Bald has a distinct
`hair_01_bald_cropped` node, so it is valid under the field helmet; the afro has no cropped node
and stays refused there. The last two exist
for the three hard fit pairs (tall afro with the dome, ponytail with a helmet, coat with a
backpack); M3 and M5 append the rest.

## The Small Cosmonaut at four bands (M1c-1)

`assets/blender/characters/cosmonaut.py` builds the male Small Cosmonaut (friendly chibi, 3.0 heads, bare body
1.200 m, 1.262 m with the dome) at `lodH`, `lod0`, `lod1` and `lod2` on the draft rig. Bind pose `A30`
(arms 30° off vertical) is named in `humanoid_rig.json` (`bindPose`); the fit gate of M1c-4 derives its T-pose
from it with one deterministic function.

- **Body regions.** Each body band mesh has 7 primitives in catalogue region order (head, torso, arms, hands,
  hips, legs, feet), each non-empty, all on the one atlas material (seven Blender material slots on one
  material; the export keeps one primitive per slot). The optimiser must not merge them
  (`optimiseRegions.test.ts`); `gates/bodyRegions.ts` checks order, emptiness and the single material.
- **Detail nodes.** `catalog.json` items take an optional `detail: string[]` (lower_snake_case, unique). A detail
  is a child of its part named `<node>__<detail>_<band>`, on the same skin, visible and non-empty, at `lodH` and
  `lod0`; at `lod1` and `lod2` only the details listed under "Details per band" below survive (baked into the part
  mesh); the others are dropped, and the face is painted. Any other child is an orphan (G3). The body's face details
  (eyes, eyelids, brows, nose, lips, ears) and the hair cards and flyaways are listed in `targets.ts`.
- **Materials.** Per band exactly one opaque atlas (`cosmo_atlas`, one page), one alpha-tested (`cosmo_hair`) and
  one glass (`cosmo_glass`); `gates/submissions.ts` fails a fourth material or a second atlas page. Merging the
  visible parts into three submissions is the client's job (M2b/M3), proven in M1d.
- **Height.** `gates/bodyHeight.ts` is a ratio gate (positions share one scene scale): bare body ÷ whole lodH
  composition × 1.262. Blender asserts and prints the absolute heights (bare 1.2000, shell apex 1.2620, composition
  1.2625). The dome shell apex and the composition are recorded separately; hair cards and flyaways
  are clamped in 3D below the shell apex (`clamp_to_dome`), so the composition is within 0.5 mm of the shell.

| Measured (real optimised pack)       | lodH            | lod0            | lod1          | lod2        |
| ------------------------------------ | --------------- | --------------- | ------------- | ----------- |
| Triangles (budget)                   | 36,942 (40,000) | 11,726 (12,000) | 3,918 (4,000) | 998 (1,000) |
| Bones                                | 64              | 64              | 40            | 24          |
| Atlas texel density, min px/m (rule) | 771.9 (768)     | 714.0 (384)     | 756.4 (720)   | 723.6 (720) |
| Glass min px/m (rule 300)            | 324.2           | 322.6           | 318.0         | 317.4       |
| Hair min px/m (rule 1,400)           | 1,771.9         | 1,804.9         | 1,649.0       | 1,696.1     |

Details per band (what survives; the rest is a known item for M1e):

- `lodH`, `lod0`: every detail node.
- `lod1`: baked into the part mesh: collar, belt, chest panel, cuffs, hems, soles, backpack valves, dome rim, hair
  cards. Dropped: patches, zip, pockets, hoses, elbow and knee pads, fingers, buckles, treads, lamps, connectors,
  antenna, straps, flyaways; the face is painted.
- `lod2`: baked: dome rim, hair cards. Everything else above is dropped. Mapping the colour blocks onto the
  lod1/lod2 UVs needs new UV islands per band: the experiment cost 44 atlas rows (1,932 of 2,048, 83.4 % fill, against
  1,888 and 79.7 %), so it was reverted under the no-new-atlas-rows rule and the drop is a known item for M1e.

M1e budget note: spare triangles are 3,058 / 274 / 82 / 2 (lodH / lod0 / lod1 / lod2) and will move. A second opaque
submission on top of the current three would break the hero and lod0 budget; the browser merging into three
submissions and the 2 (lod1) / 1 (lod2) submission limits still need M1d evidence.

Hair cover gate (`HAIR_COVER`): region is the back hemisphere of the head, i.e. head-skin faces behind the ear plane
(y > 0.07 m) and above the nape (z ≥ head centre − 0.07 m), clipped at the planes, seen from the back and ±40°; the
whole head skin is what the hair must hide. Occluders are decided per face by what the runtime draws: an atlas-page
face is opaque, a glass face never hides anything, and a hair-page (alpha-tested) face hides only where its painted
alpha at the face corners and centroid reaches the 0.5 cutoff, so strand cards and masked texels do not count. No skin
pixel may show there at any band (measured 0 / 0 / 0 per view at all four bands; the 1b471ef lod1 and lod2 hair gave
1,218/1,600/688 and 5,199/4,687/3,604, the 1a1d71c lod1 cap 45/192/0; the same lod1 cap with its UVs on masked hair
texels gives 15,501/12,275/12,276 px and fails, and on opaque texels passes). The gate also fails when the bare head
has fewer than 9,300 region pixels in any view (80 % of the measured minimum, 11,666 px at lod2 at 140°), so an empty
region cannot pass. Ears, temples and the face legitimately show skin and are outside the region. Further
Blender-side gates with negative controls:
`BOOT_GATE` (lod1/lod2 flat sole of each boot, left and right: footprint at z = 12 mm at least 80 % of the boot
length and 95 mm wide; a missing or flipper-shaped right boot fails),
`DECAL_GATE` (judged by identity, not connectivity: the chest flag is two discs and the patch three bars, those
counts are constants of the gate; every decal face belongs to exactly one named identity; each identity is at least
90 % visible from the front at lodH and lod0 on its own and is one piece; removing the badge and the middle stripe,
a relabelled stripe, a hidden identity or the 1b471ef placement all fail), `CARD_ROOT` (the t = 0 root edge of every
strand card and flyaway is derived from the exported UVs, the painted root channel of the hair page deciding which end
is the root; the recorded root pair must equal it; both root vertices against the hair shell sampled every 1 mm (at
most 1 mm apart where a triangle edge is at most 40 mm, coarser beyond, so a distance is never under-reported), within
4 mm; measured 0.49 mm at lodH and 0.78 mm at lod0, the 1a1d71c cards 20.7 and 20.6 mm, the 1b471ef cards 20.1 and
20.5 mm, tip indices recorded as roots 19.4 and 19.3 mm with a record mismatch, a UV flip 44.8 and 38.6 mm; the count
of cards must match), `CARD_TIP` (the tip stand-off of the lowest rung of cards, see below), and the lod1 hands are in
`HAND_GATE`.

`CARD_TIP`: every card (flyaways are free by design) rooted at or below z = 1.155 m (the lowest rung; it includes
everything at or below the ear line, so the M1c-3 rule stays covered; nothing in this asset roots at the ear line
itself) must end within N = 22.0 mm of the head skin plus the hair cap and locks (no other card counts as a shell).
The number of such cards is a constant per band (15 at lodH, 3 at lod0). N is the geometric mean of the lodH maximum
as shipped (18.4 mm) and the d2872cb lod0 cards (26.3 mm), ratio 1.43; the margins are 19.4 % (lodH) and 19.5 % (the
d2872cb control), not 25 %, because no N gives 25 % on both sides. The shipped lod0 cards now stand 17.2 mm off
(27.9 % margin). The gate measures tip stand-off, not how the cards read; the look is judged on the sheets. Rule for
M1c-3: no hair card tip stands free of the head shell below the ear line.
The density minima of the rebuilt pack (px/m): atlas 771.9 / 714.0 / 756.4 / 723.6, glass 324.2 / 322.6 / 318.0 / 317.4,
hair 1,771.9 / 1,804.9 / 1,649.0 / 1,696.1 (lodH / lod0 / lod1 / lod2). The shortened lod0 cards moved the lod0 hair
minimum from 1,680.3 to 1,804.9.

Blender-side look gates run in every build (each with a negative control): `HAND_GATE` (a 24-azimuth turntable: the
silhouette width of each hand at the finger mid-point from every 15° must be at least 30 mm with min/max at least
0.6, fingertip at least 8 mm, length 132 mm ±10, at lodH and lod0; the hand is a bulky rounded mitten and the
previous flat hand must fail; its input is the suit's vertex tag `hands`, a builder label, so the length and
fingertip clauses are what catch a retagged blade: the 4de3fa5 hand retagged to the palm only keeps width 36.9 mm and
ratio 0.61 at lodH but fails on length 55 mm and tip 6.7 mm), `BODY_GATE` (no body pixel below the collar at lod2
front and 3/4; occluders are only faces the runtime draws opaque, by the same page and alpha filter as the hair cover
gate, so sleeves and mitts moved onto the glass page or onto masked hair-page texels leave 4,284 / 3,403 body pixels
and fail), `FACE_GATE` (lod1/lod2 brows are arched bars of aspect at least 3:1 and within 15 % of lod0's length, the
mouth is one connected arc within 20 % of lod0's width, a nose tint at lod1/lod2; it judges the exported atlas PNG read
back from disk through each band's head UVs, not the builder's in-memory painting, and the round-3 painting written
into a PNG fails at lod1 and lod2) and `HAIR_GATE` (coefficient of variation of lock width and length at least 0.10,
measured on the built geometry: every connected piece of the main hair mesh except the cap, principal-axis extents;
the requested sizes are not read, and locks built at one size fail).

`LOCK_GATE` (lod0 only, lib/lock_gate.py): the locks are the connected pieces of the main hair mesh other than the cap;
the farthest vertex of each lock, measured on surface samples, must be within MAX_LOCK = 25.9 mm of the head skin plus
the cap (the geometric mean of the fixed maximum, 18.8 mm, and the 7fbb69c maximum, 35.8 mm; margins +38.0 % on
both sides, printed as limit / worst - 1 and old / limit - 1). The count of locks is a constant (26). The 7fbb69c
lod0 locks (40 locks, 14 over the limit) fail; one lock moved 30 mm off the head fails; a lock merged into the cap
piece fails (count); an empty set fails. The cause of the V6 shards was the lock rows at elevation -11 and -36
degrees (8-vertex bipyramids 85 mm apart, 25 to 36 mm off the head); lod0 no longer builds them and the 12 degree row
is sunk 10 mm into the cap. The pack carries one proxy of it: `gates/hairLocks.ts` caps the lod0 main hair mesh at 740
triangles (652 now, 820 with the rows), since a pack cannot hold the stand-off. lodH, lod1 and lod2 are not judged
(lodH reads as a chain of smooth lenses, lod1 has 6 locks over 20 mm; both recorded for M1e). Rule for M1c-3: no lock
or card of a low-poly band stands free of the cap or the head below the cap edge.

### Known items for the M1e look-dev review

- Back and sides of the hair read as overlapping scales at 1.5 m and lod0 shows pointed diamonds up close; at 8 m
  it reads as curly hair. Jitter and a whorl were tried (`sheets/s8/review_backhead_after.png`,
  `review_lod0_backhead_after.png`). The locks-plus-alpha-strand-cards approach is re-judged in M1c-3 (hair
  catalogue).
- Front view at 8 m: the mitt tapers to a point (`sheets/s9/review_handsfront_after.png`).
- The dark tufts under the dome at lod1 and lod2 are the baked `hair_03_short__cards`; the dome-accent drop
  (see the atlas note above) stays for M1e.
- lod1 has 6 locks more than 20 mm off the head (not judged; approved at its distance); lodH's lock rows read as a
  chain of smooth lenses.

Triangles exclude the `hair_03_short_cropped` node (used under helmets). Pack triangles are 36,942 / 11,726 /
3,918 / 998 (Blender counts before welding: 37,314 / 11,786 / 3,930 / 1,002).
Pack: 13 files, 2,438,468 bytes (glTF 248,951, bin 572,316, 11 KTX2 textures, largest file 9.1 % of the 6 MiB limit).
Height 1.2000 m bare, 1.2620 m dome shell apex, 1.2625 m composition. Atlas page 2048² painted at 776 px/m, 79.7 %
of the page used
(1,888 of 2,048 rows): the opaque atlas is nearly full at this density, so the wardrobe of M3 and M5 needs more pages
or a lower density (2048² at 768 px/m holds about 7.1 m² of surface). Glass 512², 25 % used; hair 512², 1.4 %.

### Clips and the sleep pose (M1c-2a)

Four clips at 30 fps, LINEAR keys, rotation tracks plus a pelvis translation: `idle` 4.0 s (120 frames, two 2.0 s
breaths per loop, plus a blink), `lie_down` 1.5 s (45), `sleep` 5.0 s (150, one breath per loop, lids closed) and `get_up`
1.5 s (45). Body tracks live in `assets/blender/characters/clips.py`; the lid tracks call `lids.lid_angles(alpha)` and
copy none of its numbers. The lying pose: pelvis at the origin, spine horizontal, head toward +X, left side down,
pelvis on the floor within the gate band. Gates (constants in `gates/poseMotion.ts` `POSE_LIMITS`, each with a
control that fails it): gate 1 track structure; gate 2 seams at most 1.0 mm and any-phase joins (lids excluded) idle
to lie_down 45 mm, sleep to get_up 20 mm; gate 3 torso surface peak to peak, idle p95 in [6.3, 24] mm, sleep p95 at
least 2.7 mm, sleep/idle at most 0.66, breath period ratio at least 1.8; gate 4 lowest visible and opaque vertex in
[-2, +3] mm at every key of the lying clips and the pelvis within 20 mm of its origin in all four; gate 5 the
optimised clips against the export (in the build, right after `optimise`, not in the tree check); gate 6 eye visibility (`gates/poseEyes.ts`, `poseEyeGate.ts`: the lod0 eye rasterised
in five head-relative views, each lid pose against the open reference: closed at most 8.9 % in sleep, at the end of
lie_down and at the start of get_up; one idle blink of 3 to 15 frames reaching at most 30 %; lie_down and get_up
monotone within 2 points; at least 5,000 open reference pixels per view, none skipped; a lid pivot moved along the hinge
axis changes nothing visible and is not judged; the closed limit is one-sided, so a pivot moved down still passes at 3 and
6 mm (it fails at 12 mm), while one moved 3 mm up, forward or back fails it) and the lod1 lid
guard (four lid joints; 36 = 4 x 9 lid-weighted lod1 vertices, all in one primitive of one mesh, the head's four 3 x 3
patches, every one a corner of a lid-only triangle, 32 such triangles; no lid weight elsewhere); gate 7 lod1 p95 at most 7.6 mm, lod2
p95 at most 6.6 mm, p99 at most 20 mm (bind-pose surface transfer; lod1 is judged without its lid-weighted vertices, the
all-vertices figure is printed beside it); gate 9 spine within 20 degrees of horizontal, arm
fraction at least 0.80, head within 20 degrees of +X. E1 (the Blender-derived pose fixture) and E2 (the pack against
Blender's depsgraph, with Blender's weights at most 0.5 mm, with the pack's 8-bit weights within the E2b ceilings;
the frames it requires per clip are listed once in `poseOracle.ts` `ORACLE_FRAMES`, and a missing or extra clip or
frame, or a clip whose last frame is not the pack's, fails) run under `assets:verify` for the cosmonaut (`verifiesPoseFixture`, `verifiesPoseOracle`); CI has no Blender and runs
only their unit tests. The pose gates (1 to 4, 6, 7 and 9, the lod1 guard included) run only on the decoded optimised pack,
in the tree check (`assets:check`, and the end of `assets:build`); `optimise` calls the `extra` hook once on the
float-weight intermediate with the stage `'intermediate'` and no decoded document, where only the M1c-1 gates run.
Remapping a joint that no clip moves is not observable until M1c-5.

### The SLEEPING band (M1c-2b)

A runtime label strip on the dome's rim, not paint on it and no Blender change: the text is not in the pack. Spec:
`packages/characters/src/sleepBand.ts` `SLEEP_BAND_SPECS`, keyed by headwear id (catalogue headwear with
`sleepBand: true`; id 2 declares it and has no art and no spec yet, so a built pack that wears it fails `assets:verify`).
An opaque backing ribbon (suit blue `#2f6fbd`) carries the letters (`#c9d2d9`), existing palette only. Radius 190 mm
(the largest decoded rim vertex radius over the four bands in the strip's span, 189.0 mm, plus a 1 mm standoff),
height 758 to 837 mm, letters 68 mm (7.7 px at scale 0.75 and 6 m, 22 % over the 6 px floor), 2 mm padding at each end.
The strip follows `j05_head` (bind-to-posed matrix in scene axes) and reads left to right for a viewer outside with the
head upright; in the lying pose it reads rotated 90 degrees. Letters are a committed stroke skeleton per glyph drawn
as an 8-bit mask, one texel per millimetre (349 x 79, 27.6 kB): a deviation from a font, chosen so the mask is identical on
every machine (no canvas, no font; a digest is pinned in the unit test).
`SleepBandLayer` draws every sleeper of one headwear with one shared mask and material and one `InstancedMesh` per
copy (+1 draw call per copy, no shadow). Its draw range is the scene's policy (24 m is the intent); the strip floats
1 mm above the rim with a polygon offset, and 24-bit depth with near 0.1 m and far 360 m resolves about 0.3 mm at 24 m.
The letters glow by night (`nightFromSun`: 0 from 4 degrees of sun, 1 from -6, smooth between).

One copy, on the back arc at 216 degrees from the face (toward the right). Why there: the face side of the dome has
no room, the connectors sit at plus and minus 28 degrees and the lamps at about plus and minus 81; in the lying pose the
backpack antenna is at 152 to 158 degrees and the nearest lamp's lower edge at about 274.5, so the 105 degree copy fits
between them 5.7 degrees clear of each (5 is the gate's minimum; the slack is thin). The spec keeps a `copies` array; the
face side has no band and G6 does not judge it. The band is visible from behind the sleeper's head only; nothing aligns
the camera with it at join or wake (`rig.ts` starts at yaw 0).

G6 (gates in `tools/assets/src/gates/band.ts` and `bandPixels.ts`, poses in `bandPose.ts`):

- Node, in `assets:verify` for the cosmonaut (`verifiesBand`): the committed lying head pose equals the pack's (1 mm,
  0.5 degrees); the strip radius agrees with the rim of all four bands within 2 mm (`RIM_AGREEMENT_M`; the brief said
  1.5, the red test needed 2; lod2 has 8 segments and its surface sags about 14 mm mid-chord although its vertices
  agree, so the strip floats there: a known item); the copy is at least 5 degrees clear of connectors, lamps and the arm;
  the copy faces the frame-0 camera within 10 degrees at four sleep frames (measured 0.9 degrees; a fixed behind-the-sleeper
  camera would be 13.5 to 14.5 degrees off because of the head tilt); more than 60 % of the strip is visible
  from the copy-facing camera against the pack's own triangles (the face side is not separated by this measure, 0.92
  against 1.0, so the face-side control is judged in the browser).
- Browser (`tests/e2e/sleepband.spec.ts`, hook `renderBand`): the scene's renderer draws two passes of one view
  (lit, and flat with ink in red and strip in green). Limits: letter height at least 6 px, letter pitch at least 3 px,
  contrast at least 3:1 (WCAG large text; the 90th percentile of the letter pixels is used, because the edges of 1 px
  strokes blend into the strip). Copy-facing camera at 6 m, scale 0.75 and 1, day and night, a pitch of 0.35 (the copy's
  normal is 21 degrees up): height 8.0 px (+33 %), pitch 4.16 px (+39 %), contrast 3.87 (+29 %) at 0.75 by day; 12.7
  at night. The azimuth scan in 5 degree steps gives a legibility cone 90 degrees wide (315 to 40, limit 60); height
  falls to 6 px at 8.0 m. Controls through the same call, all caught: 3 cm letters, text not drawn, copy facing up,
  face side, a strip 14 mm inside the rim, ink the colour of the backing. A mirrored mask is not a control (no
  independent oracle); the unit reading-direction tests cover it. A strip only 3 mm inside the rim is not hidden at its
  oblique ends because of the polygon offset: the Node 2 mm rim check is what catches small radius errors.
- CI runs the unit tests and the browser spec over a synthetic rim at the committed pose (no glTF, no Blender). The same
  spec runs over the real pack locally: `BAND_REAL_DIR=<build dir> BAND_EVIDENCE=<dir> npx playwright test sleepband.spec.ts --project=characters`
  (the build dir holds `out/characters/cosmonaut.gltf`; textures are not needed, the probe strips them and draws the
  body as an occluder). Evidence PNGs go to `BAND_EVIDENCE`.
