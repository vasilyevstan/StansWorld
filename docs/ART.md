# Art pipeline

Status: the build, gate and promotion pipeline (M1b) is in place and proved on a fixture; the
first real asset, the small cosmonaut, follows in M1c. Every visible asset is designed in
Blender, built by scripts and iterated with the Blender MCP. Original assets only: nothing
downloaded, nothing AI-generated.

## Rules

- Scripts under `assets/blender/` are the source of truth and are deterministic (fixed seeds).
- Headless builds: `Blender -b --factory-startup --python-exit-code 1 -P <script>.py -- <args>`.
- Build output goes to a scratch folder outside the repository; only validated outputs are
  promoted to the runtime pack, and a build that fails leaves the previous pack in use. A crash in
  the middle of the swap, or a failure to put the old pack back, is the exception: it is reported
  with the rename that repairs it (see "From a Blender export to a runtime pack").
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
  leaves the run folder in place; a failed build always does. The cosmonaut's pose gates (1 to 4,
  6, 7 and 9, the lod1 lid guard included) run only on the decoded optimised pack, in the tree
  check (`assets:check`, and the end of `assets:build`); gate 5 (clip fidelity) runs in the build
  right after `optimise`, against the exported intermediate, not in the tree check; the optimise step calls the target's `extra`
  hook once on the float-weight intermediate with the stage `'intermediate'` and no decoded
  document, where only the M1c-1 gates run.
- `npm run assets:check` (Node only) runs the runtime gates on the committed folder. `npm run check`
  and CI run it; with no committed assets it passes and says so (a folder that holds only links is
  not "no assets"). It also reports a promotion that did not finish: a `.next-*` or `.previous-*`
  generation left next to the folder, a missing folder with one generation left (the message names
  the rename that puts it back; a staged one is also to be checked), a missing folder with several
  (only one can be the folder and their manifests cannot say which one is intact, so a single
  finding lists them, tells you to rename the one to keep and run the check again, and says
  nothing about deleting), and a folder that is a link or a file. A left-over generation, staged
  or parked, is only called "delete it" while the runtime folder beside it lists at least one pack
  and passes every check: next to a folder that is a link or a file, is empty, lists no pack, has
  a broken or unreadable manifest or fails a check, it says "keep it until it does, it may be the
  only good copy". The neighbours of a folder are listed even when a link or a file stands in its
  place. An entry of the runtime folder that cannot be read (a folder, a link to itself, a named
  pipe or a device where a file should be, a folder that cannot be listed) is a finding that names
  it, not an exception; a named pipe or a device is refused by name, without waiting for a writer
  and without reading it as an empty file. The copies a build makes (the files of the runtime
  folder, the new pack, the checked tree) read a file the same way, so one that is replaced by a
  named pipe after its folder was listed is refused by name too, not waited for, and one that is
  replaced by a link is not followed (it fails with ELOOP), not even when the link leads to the
  same bytes.
- `npm run assets:verify [-- <target>]` (Blender, `ktx`, scratch folder) is G7: it builds twice and
  compares every hash, then damages copies of the result four ways (a flipped byte in a buffer, a
  missing texture, a stray file, a stray link to a buffer) and requires the checker to reject each.
  Both run folders are kept when anything is found. For a target with `verifiesPoseOracle` it also runs
  `pose_oracle.py` in Blender on the pack it just built and compares the client evaluator with the depsgraph (E2);
  that adds about a minute.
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
   (G5), texel density (G9) and the structure of the pack (G2, G3, G5). The `.glb`, the materials
   file and every map it reads from the stage folder must be regular files that lie inside it: a
   link is refused, whatever it points to. The rig baseline export is read the same way.
3. It binds each baked map once, encodes it to KTX2 with `ktx`, names the file after the hash of its
   bytes (`tex/<16 hex digits>.ktx2`) and applies meshopt compression with quantisation. The
   compressed pack is read back and must have the vertex total it had before compression and the
   same number of triangles in every named node. Positions, normals and texture coordinates are not
   compared (see the limits at the end).
4. The files that were written are checked (G11: the shape of the glTF first, the loader last), and
   then the whole tree a promotion would leave behind: the runtime folder as it is now plus this
   pack, described by a manifest of hashes and sizes. The tree is assembled in a new, empty folder
   (anything else, or a link, is refused). A runtime folder that is a link, or that holds anything
   but folders and regular files, is refused before anything is written. The build records what it
   read of the runtime folder: the list of its files and the hash of its manifest.
5. Only a tree that passes everything is promoted. A promotion takes the runtime folder, checks
   what it took against what the build read and swaps the new folder in; it never writes into a
   live file and never deletes anything the build did not read.
   1. It refuses to start while a `<runtime>.next-*` or `<runtime>.previous-*` folder is left over
      from a promotion that did not finish (or is running at that moment), and while the tree is
      missing, is a link or holds anything but regular files. Every root a tool is given (the tree,
      the base, the runtime folder) is first resolved to a plain path, so `assets/`, `assets/.` and
      `assets` are one root, and a link spelled with a trailing slash is refused as the link it is
      (the file system would follow it silently). A root with `..` in it is refused instead of
      resolved: after a link the file system reads `hop/../local` as a folder next to what `hop`
      points to and a path library as a folder next to `hop`, so one would be checked and the other
      written.
   2. The tree is copied as fresh files into `<runtime>.next-<token>` and verified there against
      its manifest, byte for byte, the manifest file included.
   3. A runtime folder that did not exist when the build read it must still not exist, and one that
      did must still exist.
   4. The runtime folder is taken by renaming it to `<runtime>.previous-<token>`. The file system
      lets one promotion do that to one generation, so this rename decides between two promotions.
      What was taken must be what the build read: a real folder of regular files with the same
      file names and the same manifest. If not (a file added or removed, another manifest, a
      link), the generation is moved back and the build stops with what changed, for example "the
      runtime folder changed while this build ran (its files changed: added notes.txt); build
      again". If it cannot be moved back, the message says where it is and which rename restores it.
   5. The new folder is renamed to `<runtime>`. If that fails, the old generation is moved back and
      the original error is reported (if it cannot be moved back, the message says where it is). A
      first promotion that finds a folder already there is refused: another promotion installed
      one first.
   6. The old generation is removed; if that fails, the build says the promotion happened and names
      the folder to delete.

   The folder a reader finds is the old generation or the new one, never a mix. Between the two
   renames there is a moment with no runtime folder; a crash in it leaves a `.previous-*` folder
   and the `.next-*` copy that was being installed, which `assets:check` reports: one left-over
   generation with the rename that puts it back, several as one finding that names them all and
   leaves the choice to you (rename the one to keep and run the check again; it says which of the
   others are safe to delete once that folder passes). The run folder is removed unless `--keep`
   was given or the build failed. A build that fails before the take leaves the runtime folder
   exactly as it was, and one that fails after it puts the old generation back.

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
  than four influences or weights that are not normalised, an animation track is aimed at a joint
  that is not in the rig, or the skin attributes have the wrong kind: `JOINTS_0` must be a VEC4 of
  unsigned bytes or shorts (not normalised), `WEIGHTS_0` a VEC4 of floats or normalised unsigned
  bytes or shorts, and each as long as `POSITION`. The structure is checked again on the committed
  files.
- **G7** (`assets:verify`): two builds of the same sources write different files, or a damaged
  copy of the result passes the checker.
- **G8** (build; the statistics again in check): a material does not declare its baseColor, normal
  and ORM maps (and its tint mask when tinted); a map is blank (no channel has a standard deviation
  of 2 or more on the 0 to 255 scale); or a tint mask channel has under 0.5% of its pixels at 128 or
  more. The statistics are stored in the manifest, so the committed files are judged without the
  PNG sources. A primitive with no material, or with one that does not exist, fails too (build and
  check). On the committed glTF (check), every material that a primitive uses must bind a
  baseColor, a metallicRoughness, a normal and an occlusion texture. Whether a material should carry
  a tint mask is not recorded in the glTF, so that requirement is judged at build time only.
- **G9** (build, check): a material's texel density (texture size times the square root of UV area
  over surface area, per primitive) is under the minimum its target sets for that LOD band; or a
  rule matches no measurement at all (a pack that lost every measurement, or a band no primitive is
  in, would otherwise pass); or, on the committed files, the manifest records more, fewer or other
  measurements than the pack has primitives, by node and material name, or a band other than the
  one the node's name says (`_lodH`, `_lod0`, `_lod1`, `_lod2`). The band that decides which minimum
  applies is always the one in the node's name, never the recorded one. The build judges coverage
  only when nothing else has failed, because an earlier failure would explain the missing
  measurement.
- **G11** (build, check): a runtime `.gltf` is not glTF JSON, does not use and require
  `EXT_meshopt_compression` and `KHR_texture_basisu`, carries a fallback, embedded, PNG or WebP
  image, or has a buffer that is not an external `.bin` next to it; or a texture is not named after
  its content hash, or is not a 2D Basis Universal KTX2 with a complete mip chain, sides that are a
  multiple of 4 and the transfer function its use needs (sRGB for colour, linear for data). The
  file must also be well formed for a loader: glTF 2.0, every reference (scene, node, mesh, skin,
  accessor, buffer view, material, texture, image, animation sampler) names something that exists,
  every accessor and buffer view lies inside its buffer, and the nodes form trees. An accessor may
  not use sparse storage or a fractional `byteOffset`; a buffer view with `EXT_meshopt_compression`
  needs a valid count, byteStride, mode and filter (stride rules per mode and filter, `byteLength`
  equal to count times stride, a multiple of 3 for TRIANGLES); animation samplers and channels must
  be lists of objects and every channel names a target and a path (translation, rotation, scale or
  weights). Every table the format has (accessors, animations, buffers, buffer views, cameras,
  images, materials, meshes, nodes, samplers, scenes, skins, textures) must be a list of objects,
  and what a loader reads out of an entry must have the type it expects: `extensions`,
  `EXT_meshopt_compression`, `pbrMetallicRoughness`, a texture reference, an animation sampler or
  channel and a morph target are objects, `normalized` is true or false, a stated `byteStride` is a
  whole number above zero, and a node's `camera`, a texture's `sampler` and every morph target
  attribute name an entry that exists, and a skin lists its `joints`. These rules name the kinds of
  damage known to break a loader, so they cannot be complete, and the last step of the chain is the
  loader itself (below). `gltfShape.sweep.test.ts` holds the rule behind all of it: it gives every
  value of a real pack, and every property of glTF 2.0 that the pack lacks, each of seven wrong
  values (and deletes each value), and whatever the whole chain lets through must load in the
  gltf-transform loader with the meshopt decoder. Any finding of this shape check stops every other
  gate on the file, which would otherwise read damaged data.
  Then the data itself is read: the meshopt decoder runs over every compressed view of a stored
  buffer and a view that does not decode is a finding; every mip level of a UASTC texture, plain or
  Zstandard-compressed, must hold the blocks its size needs, and a Zstandard level must inflate to
  exactly the bytes it declares (inflation is capped at that length). Node's decoder judges what
  follows the first frame only for some level sizes and some tails, so trailing data is not a
  dependable part of the verdict (see the limits).
  A pack the checker cannot evaluate is itself a finding that names the pack and the error, and
  the other packs are still judged. Basis LZ (ETC1S) payloads are not decoded yet (see the limits).
  Last, a pack with no other finding must load. It is read by the gltf-transform reader the build
  reads its own output with (every Khronos extension, the tint mask and the meshopt decoder), given
  the buffers the gates have just judged under the `uri` the glTF spells them with (the reader
  never opens an image) and a copy of the JSON, because the reader rewrites what it is given. A
  pack it cannot read is a finding with the reader's message (for example a required extension it
  does not know, or a light or variant extension with a null entry) and it stops the gates that
  read the JSON, as a shape finding does.
  This is the catch-all behind the shape rules: the sweep fails if the stage leaves the chain or
  stops seeing what the reader sees.
- **Manifest** (build, check): a hash, size or file list disagrees with the folder, a file is
  missing, stray or used by no pack, a pack uses a file its entry does not list, or the folder holds
  an entry that is not a regular file (a link, a named pipe).

Not in place yet, as planned: G4 (garment fit, M1c), G6 ("SLEEPING" legibility, M1c) and G10
(coverage and variation, M4). The network half of G1 (one request for a shared atlas) is the
browser test T1 of M1d-c1 on the committed fixture in `tests/fixtures/assets` (two targets,
`runtime` and `runtime_b`, that share all four atlas maps; its README has the build commands); the
cumulative transfer is still to come. The tool code itself was mutation-checked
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
- **Links at a root are refused; the tools trust their own run folder.** The stage files are read
  through `readInside`: the path must stay inside the folder as written, name a regular file (a
  link is refused, whatever it points to) and still lie inside the real folder once resolved. The
  assembled tree must be a new, empty folder and the runtime folder a real folder of regular files:
  a link where either should be is refused, so are links inside them, and a promotion copies into
  a fresh folder with exclusive writes, so no existing file, and no link, is ever written through.
  Every copy reads its source through the open file, without waiting and without following a link
  at the file itself (`readRegular` with `followLinks: false`): a named pipe or a link that takes
  the place of a listed file is refused by name, not waited for and not read through. A folder
  in its place, or a read through the open file that fails (EISDIR, EACCES, EIO, even ENOENT), is
  refused with the error it failed with: the name is never read again and nothing is copied for
  it. (If closing the file fails as well, the error of the close is the one reported, as it is
  after a read that worked: the file is closed in a `finally`.) The reader of the runtime folder
  for checks (`diskReader`) still follows links, and its findings about them are unchanged. Only
  the last part of a path is looked at (see the limits below).
  The boundary is deliberately narrow: the tools trust the run folder they create and the
  repository's Blender scripts, and the folders above a root may be links. A root is resolved to a
  plain path before it is judged, because the file system follows a link that is spelled with a
  trailing slash or a dot (`alias/`, `alias/.`), and a root with `..` in it is refused, because
  after a link the file system and a path library read it as two different folders. It guards
  against a mistake; it is not a sandbox.
- **The loader is the last gate.** The shape rules of G11 list what is known to break a loader; the
  loader itself answers for what nobody listed. The reader is gltf-transform's (the one the build
  uses to read its own output), run once per pack and only when nothing else has a finding, so it
  costs one read of a pack that is already good. It sees the bytes of the buffers the earlier gates
  judged, not a second read of the files.

## Evidence (M1b, fixture)

Measured on the development machine with Blender 5.2.3 and KTX-Software 4.4.2:

- `npm run assets:verify -- fixture` passes: two builds write identical files and all four damaged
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
- **What the promotion check does not see.** The rename that takes the runtime folder decides
  between two promotions, and what was taken is compared with what the build read by file names
  and manifest hash. The bytes of the asset files themselves are not hashed again, so a file
  rewritten in place between the build's read and the take is not noticed, and neither is an empty
  folder added in that gap. A promotion that starts while another one is staging or holds the old
  generation finds its `.next-*` or `.previous-*` folder and refuses as if an earlier one had not
  finished. Promote from one build at a time.
- **The guard sees content, not identity.** A generation whose files and manifest are byte for byte
  what the build read is accepted, whoever put it there, so a second promotion that installed the
  same bytes first cannot be told apart from the original. Nothing is lost by it: what is in place
  is exactly what the build read.
- **A folder swapped for a link after it was listed is still followed by a copy.** A file of the
  runtime folder, the new pack or the checked tree that is replaced by a link, or by a named pipe,
  after its folder was listed is refused, because the copy opens the file itself without waiting and
  without following a link. That flag covers only the last part of the path, and Node cannot open a
  file relative to a folder it already holds, so a folder on the way that is swapped for a link in
  that gap is followed and a file of the same name is read from where the link leads. That read is
  not prevented. What stays in the final tree is still checked against the manifest hashes (the
  assembled tree in the build, the staged copy in the promotion), so different bytes that stay are
  refused and the same bytes are indistinguishable from the original; bytes that a file of the new
  pack then replaces never reach the final tree and are not checked. Like the rest of the trust
  boundary above, this is a guard against a mistake, not a sandbox against a process that writes
  into the runtime folder while a build runs.
- **Zstandard data after the first frame is not reliably judged.** G11 decodes a Zstandard level
  with Node's `zstdDecompressSync`, and whether a tail after the first frame fails the level depends
  on the level's size and on the tail. What follows is all that is known: a probe on Node 24.13.1,
  with the output limit set to the declared size, over 16 level sizes from 64 to 131,072 bytes.
  Tails that were not tried are not covered.
  - With the default decoder, a whole nonempty second frame (10 and 56 bytes), that frame cut off at
    10 bytes, eight stray bytes and one zero byte were refused at 16,384, 32,768, 49,152, 65,536 and
    131,072 bytes, the exact multiples of Node's 16,384-byte output chunk among the sizes tried, and
    accepted at 64, 100, 1,000, 16,383, 16,385, 16,400, 32,767, 32,784, 49,153, 65,537 and 100,000
    bytes.
  - A second frame cut off at 9 bytes or at its first byte alone, an empty frame (the 9 bytes the
    compressor writes for no data) and skippable frames (8 bytes with no payload, 12 with four) were
    accepted at every size tried, with the default decoder and with `chunkSize`. The empty and the
    skippable frames add no bytes to the output.
  - With a `chunkSize` equal to the level size, the four tails that are refused by default were
    refused at every size tried, so their verdict no longer depended on the size. Node rejects a
    chunk under 64 bytes, and a 64-byte chunk is never filled by the 16 to 48-byte levels at the end
    of every mip chain, so that would only shrink the limit and it is not done.

  The real encoder writes one frame per level, so what the pipeline produces is not affected; a
  reader that treats trailing data as an error is judged when the Basis transcoder comes in with
  M1c.

- **The loader that judges a pack is gltf-transform's, not the browser's.** The last gate reads a
  pack with the reader the build uses. Three.js `GLTFLoader` is another implementation, and a pack
  that one reads and the other refuses is judged in the client (M1d).
- **What the sweep does not reach.** It tries the first three entries of each list, the tables and
  properties it is seeded with (two cameras, a node that looks through one, a material extension
  with a texture reference) and the seven wrong values; a value nobody seeded is left to the loader
  stage, which has no such limit. Its oracle is given a fixed set of files under the `uri` spellings
  of the real pack, so a mutation that respells a `uri` (`./fixture.bin`) makes the oracle throw by
  itself; those spellings are judged by `format.test.ts`, which hands the loader the files under
  the spelling the glTF uses.
- **Basis LZ payloads are not decoded.** G11 reads the header, the level table and the sizes of an
  ETC1S texture, not that its payload transcodes; the Basis transcoder comes with M1c, which also
  judges the real atlases.
- **Atlas submissions.** "At most 3 main-pass submissions per character" may not hold when wardrobe
  items need more than one atlas page. It is measured in M1c; a conflict goes to the owner.
- **Mutations that no test can catch, on purpose.** The `Math.max(0, …)` guard in the standard
  deviation (a flat 8-bit image gives exactly 0, any other far more than the rounding error); the
  exact cut-off for a degenerate triangle in G9 (1e-12 m², while the tests pin that a zero-area
  triangle is skipped and one of 5e-11 m² is counted); the name of the inverse-bind-matrix accessor;
  the file name of a second buffer (an export has one); and the meshopt `level` and
  `quantizationVolume` options (see the second limit).
