# Art pipeline

Status: starts in M1. Every visible asset is designed in Blender, built by scripts and iterated
with the Blender MCP. Original assets only: nothing downloaded, nothing AI-generated.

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
