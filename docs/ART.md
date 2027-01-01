# Art pipeline

Status: the build, gate and promotion pipeline (M1b) is in place and proved on a fixture; the
first real asset, the small cosmonaut, follows in M1c. Every visible asset is designed in
Blender, built by scripts and iterated with the Blender MCP. Original assets only: nothing
downloaded, nothing AI-generated.

## Rules

- Scripts under `assets/blender/` are the source of truth and are deterministic (fixed seeds).
- Headless builds: `Blender -b --factory-startup --python-exit-code 1 -P <script>.py -- <args>`.
- Build output goes to a scratch folder outside the repository; only validated outputs are
  promoted to the runtime pack, and a failed build leaves the previous pack in use.
- Runtime models are `.gltf` with external `.bin` and content-hashed `.ktx2` textures, compressed
  with meshopt. A shared atlas is one file, fetched once.
- Approved contact sheets (WebP, at most 300 KB each) are committed to `docs/art/` at the look-dev
  checkpoints.

## High detail is measurable

Every asset is reviewed at three distances (close, mid, far) and must pass gates for its detail
inventory, texel density, triangle bands, ground coverage and variation. The measured build time
and budget of each module are recorded here as M1 proves them.

## Commands

Every command refuses an option it does not know and an argument it does not take (`--keep=yes`,
`-k`, a bare `--`, a second target) with the usage of that command, before it reads the
environment or starts anything.

- `npm run assets:setup` (once; needs the network and the scratch folder) downloads the pinned
  KTX-Software 4.4.2 arm64 package, requires its size and SHA-256 to match, expands it without
  running the installer and copies it to the git-ignored `.tools/ktx-4.4.2`.
- `npm run assets:build -- <target> [--no-promote] [--keep]` (Blender, `ktx`, scratch folder)
  builds a target, runs every gate and promotes to `apps/web/public/assets` only when all of them
  pass. A target whose `promote` flag is off, like the fixture, is built and checked only. `--keep`
  leaves the run folder in place; a failed build always does.
- `npm run assets:check` (Node only) runs the runtime gates on the committed folder. `npm run check`
  and CI run it; with no committed assets it passes and says so (a folder that holds only links is
  not "no assets"). It also reports a promotion that did not finish: a `.next-*` or `.previous-*`
  generation left next to the folder, a missing folder whose previous generation is still there
  (the message names the rename that puts it back), and a folder that is a link or a file.
- `npm run assets:verify [-- <target>]` (Blender, `ktx`, scratch folder) is G7: it builds twice and
  compares every hash, then damages copies of the result four ways (a flipped byte in a buffer, a
  missing texture, a stray file, a stray link to a buffer) and requires the checker to reject each.
  Both run folders are kept when anything is found.
- `npm run assets:rig-baseline -- <target>` (Blender, scratch folder) writes the frozen rig
  contract of a fresh export, formatted like the rest of the repository, so a review can diff it.
  The export must itself be a valid contract (a skin without inverse bind matrices, or a LOD that
  names a joint the rig lacks, is refused) and the file is replaced in one step, so an unusable
  export leaves the committed file exactly as it was.

`BLENDER_BIN` (default `/Applications/Blender.app/Contents/MacOS/Blender`),
`STANSWORLD_SCRATCH_DIR` (default `/Volumes/BigMac_Ext/copilot_tmp/stansworld`) and `KTX_BIN`
override the defaults. Every command that needs the scratch folder first checks that it exists with
at least 10 GB free (and that Blender exists, where Blender is needed) and stops with a message
otherwise. Nothing falls back to another disk; every run folder, including the encoder's temporary
files, lives under the scratch folder.

## From a Blender export to a runtime pack

1. Blender runs the target's script headless and writes `<stem>.glb`, `<stem>.materials.json`
   (which baked map fills which slot of each material) and the PNG maps into `stage/` of a fresh
   run folder on the scratch drive.
2. The optimiser reads the export and rebuilds one skin per LOD band from the frozen rig. It
   collects every finding before it writes anything: material slots and map contents (G8), rig data
   (G5), texel density (G9) and the structure of the pack (G2, G3, G5). Every file it reads from the
   stage folder must be a regular file inside it: a link is refused, whatever it points to.
3. It binds each baked map once, encodes it to KTX2 with `ktx`, names the file after the hash of its
   bytes (`tex/<16 hex digits>.ktx2`) and applies meshopt compression with quantisation. The
   compressed pack is read back and must have the vertex total it had before compression and the
   same number of triangles in every named node. Positions, normals and texture coordinates are not
   compared (see the limits at the end).
4. The files that were written are checked (G11, the shape of the glTF first), and then the whole
   tree a promotion would leave behind: the runtime folder as it is now plus this pack, described
   by a manifest of hashes and sizes. A runtime folder that is a link, or that holds anything but
   folders and regular files, is refused before anything is written.
5. Only a tree that passes everything is promoted, and it replaces the runtime folder as a whole;
   no file of the live folder is ever written to.
   1. A promotion refuses to start while a `<runtime>.next-*` or `<runtime>.previous-*` folder is
      left over from one that did not finish.
   2. The tree is copied as fresh files into `<runtime>.next-<token>` and verified there against
      its manifest, byte for byte, the manifest file included.
   3. The live manifest must still be the one the build started from (its hash is recorded when
      the tree is assembled), else the build stops with "the runtime folder changed while this
      build ran; build again".
   4. The runtime folder is renamed to `<runtime>.previous-<token>` and the new folder to
      `<runtime>`. If the second rename fails, the first is undone and the original error is
      reported; if that fails too, the message says where the old generation is.
   5. The old generation is removed; if that fails, the build says the promotion happened and names
      the folder to delete.

   The folder a reader finds is the old generation or the new one, never a mix. Between the two
   renames there is a moment with no runtime folder; a crash in it leaves a `.previous-*` folder,
   which `assets:check` reports together with the rename that puts it back. The run folder is
   removed unless `--keep` was given or the build failed. A failed build never changes the runtime
   folder.

## Gates in place

Each gate has a negative control in its tests: a deliberately bad input must fail. "Build" means
`assets:build`, "check" means `assets:check` on the committed folder (Node only, in CI).

- **G1** (build, check): a runtime file over 6 MiB, a runtime folder over 80 MiB (the manifest does
  not list itself, so it is not in the total), or one source image encoded twice for the same slot
  (a duplicated atlas).
- **G2** (build, check): a LOD band with no triangles or over its budget: hero 40K, LOD0 12K, LOD1
  4K, LOD2 1K.
- **G3** (build, check): the nodes under `Parts` differ from the catalog (missing, orphan, or a name
  used twice, which includes Blender's `.001`), a LOD child is missing or has no triangles, or
  `Parts` or a part has a non-identity transform.
- **G5** (build, check): a joint is missing or not in the frozen rig contract, a bind matrix differs
  from it, a mesh does not use exactly the joints of its band in contract order, a vertex has more
  than four influences or weights that are not normalised, or an animation track is aimed at a joint
  that is not in the rig. The structure is checked again on the committed files.
- **G7** (`assets:verify`): two builds of the same sources write different files, or a damaged
  copy of the result passes the checker.
- **G8** (build; the statistics again in check): a material does not declare its baseColor, normal
  and ORM maps (and its tint mask when tinted); a map is blank (no channel has a standard deviation
  of 2 or more on the 0 to 255 scale); or a tint mask channel has under 0.5% of its pixels at 128 or
  more. The statistics are stored in the manifest, so the committed files are judged without the
  PNG sources. A primitive with no material, or with one that does not exist, fails too (build and
  check).
- **G9** (build, check): a material's texel density (texture size times the square root of UV area
  over surface area, per primitive) is under the minimum its target sets for that LOD band; or a
  rule matches no measurement at all (a pack that lost every measurement, or a band no primitive is
  in, would otherwise pass); or, on the committed files, the manifest records more, fewer or other
  measurements than the pack has primitives, by node and material name. The build judges coverage
  only when nothing else has failed, because an earlier failure would explain the missing
  measurement.
- **G11** (build, check): a runtime `.gltf` is not glTF JSON, does not use and require
  `EXT_meshopt_compression` and `KHR_texture_basisu`, carries a fallback, embedded, PNG or WebP
  image, or has a buffer that is not an external `.bin` next to it; or a texture is not named after
  its content hash, or is not a 2D Basis Universal KTX2 with a complete mip chain, sides that are a
  multiple of 4 and the transfer function its use needs (sRGB for colour, linear for data). The
  file must also be well formed for a loader: glTF 2.0, every reference (scene, node, mesh, skin,
  accessor, buffer view, material, texture, image, animation sampler) names something that exists,
  every accessor and buffer view lies inside its buffer, and the nodes form trees. A finding of
  that kind stops every other gate on the file, which would otherwise read damaged data.
- **Manifest** (build, check): a hash, size or file list disagrees with the folder, a file is
  missing, stray or used by no pack, a pack uses a file its entry does not list, or the folder holds
  an entry that is not a regular file (a link).

Not in place yet, as planned: G4 (garment fit, M1c), G6 ("SLEEPING" legibility, M1c), G10
(coverage and variation, M4) and the network half of G1 (one request for a shared atlas and the
cumulative transfer, with the first client scene in M1d). The tool code itself was mutation-checked
in the M1b pull request: a deliberate change to it must make a test fail.

## Design notes

- **KTX-Software in user space.** The official signed package is unpacked into `.tools/` instead of
  being installed system-wide, so nothing outside the repository changes.
- **Texture encodings.** ETC1S (small) for base colour, ORM and tint masks, UASTC (accurate) for
  normals. The transfer function is assigned explicitly, because a PNG carries none and the bytes
  of a data map must reach the GPU unchanged. Normals keep plain RGB = XYZ.
- **Quantisation.** Meshopt runs at its high level with one quantisation volume for the scene:
  positions 14 bits, colours and weights 8 (the gltf-transform defaults) and texture coordinates 14
  (characters need it to keep a 2K atlas sharp; a target may ask for another number). At this level
  the library does not quantise normals and tangents itself: the encoder's octahedral filter stores
  them in 8 bits (the default of 10 applies to the medium level only), and animation rotations go
  through the quaternion filter at 16 bits.
- **Skins.** Blender exports one skin with every joint. The optimiser rebuilds one skin per LOD band
  from the contract by joint name, copies the inverse bind matrices of the joints it keeps and
  rewrites the joint indices of every mesh in that band, so all parts of a band share one skeleton.
- **Tint masks.** `STANSWORLD_tint_mask` is a material extension that names a texture whose R, G and
  B channels mark the colourway regions. The runtime applies the colourway; Blender never bakes one
  in.
- **Content-hashed names.** A texture shared by two packs is one file, one URL and one request.
- **Links are never followed.** Everything read from a stage folder goes through `readInside`: the
  path must stay inside the folder as written, name a regular file (a link is refused, whatever it
  points to) and still lie inside the real folder once resolved. The runtime folder is treated the
  same way: a link where the folder should be is refused, so are links inside it, and a promotion
  copies into a fresh folder with exclusive writes, so no existing file, and no link, is ever
  written through.

## Evidence (M1b, fixture)

Measured on the development machine with Blender 5.2.3 and KTX-Software 4.4.2:

- `npm run assets:verify -- fixture` passes: two builds write identical files and all three damaged
  copies are rejected.
- The fixture pack is 6 files and 69,659 bytes: `characters/fixture.gltf` 21,683,
  `characters/fixture.bin` 26,312 and four KTX2 textures of 5,914, 11,811, 1,158 and 2,781 bytes.
- CI runs the Node-only gates and the orchestration (`npm run check`); its tests use a shell script
  in place of Blender and a synthetic KTX2 writer in place of `ktx`. The tests of the real encoder
  (`ktx.local.test.ts`) run only where `ktx` is installed.

## Known limits and open risks

- **Determinism (G7) is per machine and tool version.** Equal input gives equal bytes with the
  pinned arm64 `ktx` 4.4.2 (`ktx.local.test.ts` encodes each slot twice and compares the bytes).
  Another version or architecture may encode differently; the manifest diff then names the files.
- **Accuracy after compression is not measured yet.** The read-back compares the vertex total and
  the triangle count of every named node; it does not compare positions, normals or texture
  coordinates, so a quantisation that moved a vertex would pass. The meshopt level and the
  quantisation volume are judged on real models in M1c, together with the error of the 8-bit
  normals, the angular error of UASTC normal maps after transcoding and the seams between quantised
  parts in animated poses.
- **ETC1S on tint masks.** Hard edges can bleed between channels. G8 judges the source map, not the
  encoded one. A review probe of the real encoder lost a one-pixel stripe at 128 or more that was
  not aligned to a 4 x 4 block, so M1c compares ETC1S with UASTC on the real atlas, mips included;
  if a real mask shows loss or bleeding, masks move to UASTC.
- **The promotion guard is optimistic.** It reads the live manifest and then swaps the folders, so a
  build that started from an older folder is refused, but two promotions in the same instant are
  not excluded. Promote from one build at a time.
- **Atlas submissions.** "At most 3 main-pass submissions per character" may not hold when wardrobe
  items need more than one atlas page. It is measured in M1c; a conflict goes to the owner.
- **Mutations that no test can catch, on purpose.** The `Math.max(0, …)` guard in the standard
  deviation (a flat 8-bit image gives exactly 0, any other far more than the rounding error); the
  exact cut-off for a degenerate triangle in G9 (1e-12 m², while the tests pin that a zero-area
  triangle is skipped and one of 5e-11 m² is counted); the name of the inverse-bind-matrix accessor;
  the file name of a second buffer (an export has one); and the meshopt `level` and
  `quantizationVolume` options (see the second limit).
