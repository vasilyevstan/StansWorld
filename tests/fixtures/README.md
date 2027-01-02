# Runtime fixture (M1d-c1)

Two small character packs, `runtime_a` and `runtime_b`, that share one atlas of four KTX2 maps.
They exist for the character runtime's tests (`tests/e2e/zz-characters.spec.ts`, `tools/assets/src/fixtureAssets.test.ts`)
and are never served by the app: there is no `apps/web/public`, and the e2e reaches them through
Vite's `/@fs/` path.

- Bands `lodH`, `lod0`, `lod1`, `lod2` draw with 3, 3, 2 and 1 material classes.
- Clips: `idle`, `walk`, `wave` (turns `j05_hand_l`, a joint `lod2` does not have) and `slide`
  (lifts the root five metres, for the bounds test).
- Materials: opaque with the `STANSWORLD_tint_mask` extension, a cutout hair and a blended glass.
- Each distinct map exists once, as `tex/<content hash>.ktx2`; the manifest lists it once.

## Rebuild

Built by the pipeline with Blender 5.2.3 and KTX-Software 4.4.2 (`npm run assets:setup`). Run one
Blender at a time.

```
npm run assets:build -- runtime
npm run assets:build -- runtime_b
npm run assets:verify -- runtime     # two builds identical, damaged trees rejected
npm run assets:verify -- runtime_b
```

`assets:build` keeps its files under a run folder (it prints the path); the fixture folder is the
`characters/`, `tex/` and `manifest.json` of that tree. The sources are
`assets/blender/fixtures/runtime_fixture.py` and `runtime.rig.json`.

## Hashes (sha256, first 16 hex)

| File                        | sha256           |
| --------------------------- | ---------------- |
| `characters/runtime_a.gltf` | 699d57fb70496418 |
| `characters/runtime_a.bin`  | 36095a51629c4e7e |
| `characters/runtime_b.gltf` | ee384c25025952ed |
| `characters/runtime_b.bin`  | 9f9d7f3bdd6211b1 |

| Map (by content hash) | Role        |
| --------------------- | ----------- |
| `ab85b81970596a4c`    | base colour |
| `99c7e5a39ed2d217`    | normal      |
| `46d4b44dcb8ec147`    | ORM         |
| `3ea521bb6920427a`    | tint mask   |
