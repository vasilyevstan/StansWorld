// Numbers of the scene (plan 5.1, 5.5, 8.1). No Three.js import: the browser tests load this file.

export const CHUNK_M = 64;
export const CHUNKS_PER_SIDE = 16;
export const CHUNK_VERTS = 33;
export const DRAW_RANGE_M = 320;
export const FOG_NEAR_M = 200;
export const FOG_FAR_M = 340;

// The fixture's water level (the real one comes with the pack in M1d).
export const WATER_LEVEL_M = 0;

export const SKY_HEX = 0x9cc9e8;

export const FOV_DEG = 60;
export const CAMERA_NEAR_M = 0.1;
export const CAMERA_FAR_M = 360;

export const CHARACTER_HEIGHT_M = 1.2;
export const CHARACTER_RADIUS_M = 0.3;
// Nameplates hang this far above the ground of a standing character, and of a lying one.
export const PLATE_ABOVE_STANDING_M = 1.55;
export const PLATE_ABOVE_LYING_M = 0.75;

// Where a nameplate is shown, in metres from the camera's target: the awake within 64, sleepers
// within 32, a "+N sleeping" marker within 128.
export const PLATE_RANGE_M = { awake: 64, sleeper: 32, marker: 128 } as const;
export const MAX_MARKERS = 25;
export const SLEEPING_TEXT = 'SLEEPING · zzz';
