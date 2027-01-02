"""Render contact sheets for the cosmonaut.

Blender -b --factory-startup --python-exit-code 1 -P contact_sheet.py -- --out DIR [--look day|dusk]
    [--bands lodH,lod0] [--distances close,mid,far,fargrey] [--views front,threeq,back] [--strip]
    [--skincheck]

`far` is the sky backdrop; `fargrey` is the same view over a fixed mid-tone (sRGB 0.46) backdrop, for judging
silhouette and colour mass. `--skincheck` renders the body in flat magenta and counts visible body pixels below
the neck (the suit zone) in the close views; the count must be 0.
"""

import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'characters'))

import bpy  # noqa: E402
import numpy as np  # noqa: E402
from bpy_extras.object_utils import world_to_camera_view  # noqa: E402
from mathutils import Vector  # noqa: E402

from lib import cli, contact, scene  # noqa: E402
import cosmonaut  # noqa: E402
import clips  # noqa: E402

SOURCES = [ROOT / 'characters' / 'cosmonaut.py', ROOT / 'characters' / 'clips.py', ROOT / 'lib' / 'rigspec.py', ROOT / 'lib' / 'shapes.py',
           ROOT / 'lib' / 'atlas.py', ROOT / 'lib' / 'contact.py', ROOT / 'contact_sheet.py',
           ROOT / 'characters' / 'humanoid_rig.json']
GREY = 0.46
NECK_Z = 0.77  # top of the suit collar
STRIP_SPACING = 1.0
DIST_ALIAS = {'fargrey': 'far'}
# A pose sheet frames the lying figure (about 1 m long, head toward +X), so its crops are landscape.
POSE_FOCUS = (0.05, 0.0, 0.14)
POSE_DISTANCES = {'close': (1.8, 1440, 540, 1), 'mid': (8.0, 200, 100, 4), 'far': (40.0, 48, 32, 12)}
POSE_VIEWS = {'front': 0.0, 'threeq': 40.0, 'back': 180.0, 'top': None}
STRIP_TILES = 8
STRIP_FOCUS = (0.25, 0.0, 0.6)
STRIP_DISTANCE, STRIP_CROP = 3.0, (360, 500)


def place_pose_camera(cam, lights, look, view, distance, focus):
    if POSE_VIEWS[view] is not None:
        contact.place_rig(cam, lights, look, POSE_VIEWS[view], distance, focus)
        return
    contact.place_rig(cam, lights, look, 0.0, distance, focus)
    cam.location = (focus[0], focus[1] - 0.001 * distance, focus[2] + distance)  # straight down, head to the right
    contact.aim(cam, focus)


def lowest_vertex(arm, meshes, clip, frame):
    """Lowest world z (mm) of each mesh's evaluated vertices, the floor at z = 0."""
    clips.use_clip(arm, clip, frame)
    graph = bpy.context.evaluated_depsgraph_get()
    lows = []
    for o in meshes:
        ev = o.evaluated_get(graph)
        m = ev.to_mesh()
        z = [(ev.matrix_world @ v.co).z for v in m.vertices]
        ev.to_mesh_clear()
        if z:
            lows.append((min(z), o.name))
    low = min(lows)
    return 1000 * low[0], low[1]


def print_lowest(arm, meshes, band, spec):
    for item in spec.split(','):
        clip, _, frame = item.partition(':')
        mm, name = lowest_vertex(arm, meshes, clip, int(frame or 0))
        print(f'LOWEST {band} {clip} f{frame or 0}: {mm:+.2f} mm ({name})')


def pose_sheets(args, out, assets, cam, lights, look, digest, short, nodes):
    """`--pose clip:frame` renders the posed character per band; `--pose-strip clip` renders STRIP_TILES frames of a clip."""
    strip = bool(args.pose_strip)
    clip, _, frame = (args.pose_strip or args.pose).partition(':')
    frame = int(frame) if frame else 0
    for band in args.bands.split(','):
        arm, built, _stats = cosmonaut.build_character((band,), assets, suffix=f'_{band}', location=(0, 0, 0), nodes=nodes)
        for o in built[band]:
            if any(f'__{t}_' in o.name for t in args.noshadow.split(',') if t):
                o.visible_shadow = False
        clips.author(arm, [o for o in built[band] if o.type == 'MESH'])
        arm.hide_render = True
        if args.lowest:
            print_lowest(arm, [o for o in built[band] if o.type == 'MESH'], band, args.lowest)
        if strip:
            frames = [round(i * clips.FRAMES[clip] / (STRIP_TILES - 1)) for i in range(STRIP_TILES)]
            tiles = []
            for f in frames:
                clips.use_clip(arm, clip, f)
                contact.place_rig(cam, lights, look, 0.0, STRIP_DISTANCE, STRIP_FOCUS)
                img = contact.render_crop(cam, STRIP_DISTANCE, *STRIP_CROP, out / f'strip_{clip}_{band}_f{f:03d}.png')
                tiles.append((f'{clip} f{f}', img))
            title = [f'cosmonaut {band} {clip} strip, front, {STRIP_DISTANCE:g} m look={args.look}', f'inputs sha256 {short}']
            contact.save_srgb(out / f'sheet_strip_{clip}_{band}_{args.look}.png', contact.make_sheet(title, tiles))
        else:
            clips.use_clip(arm, clip, frame)
            for dist_name in args.distances.split(','):
                distance, cw, ch, k = POSE_DISTANCES[dist_name]
                tiles = []
                for view in (v for v in args.views.split(',') if v in POSE_VIEWS):
                    place_pose_camera(cam, lights, look, view, distance, POSE_FOCUS)
                    img = contact.render_crop(cam, distance, cw, ch, out / f'{band}_{clip}{frame}_{dist_name}_{view}_{args.look}_1to1.png')
                    tiles.append((f'{view}  {distance:g} m  x{k}', contact.zoom(img, k)))
                title = [f'cosmonaut {band} {clip} frame {frame} {dist_name} {distance:g} m look={args.look}',
                         f'inputs sha256 {short}']
                contact.save_srgb(out / f'sheet_{band}_{clip}{frame}_{dist_name}_{args.look}.png', contact.make_sheet(title, tiles))
        for o in [o for o in bpy.data.objects if o.name.endswith(f'_{band}')]:
            bpy.data.objects.remove(o)
    print('CONTACT_OK', short)


def skin_pixels(cam, band, distance, crop_w, crop_h, out):
    """Count magenta (body) pixels below the neck line with the body drawn flat magenta."""
    body = bpy.data.objects[f'body_{band}_{band}']
    flat = bpy.data.materials.new('skincheck')
    flat.use_nodes = True
    nt = flat.node_tree
    nt.nodes.clear()
    em = nt.nodes.new('ShaderNodeEmission')
    em.inputs['Color'].default_value = (1, 0, 1, 1)
    end = nt.nodes.new('ShaderNodeOutputMaterial')
    nt.links.new(em.outputs[0], end.inputs['Surface'])
    saved = [m for m in body.data.materials]
    for i in range(len(saved)):
        body.data.materials[i] = flat
    samples = bpy.context.scene.cycles.samples
    bpy.context.scene.cycles.samples = 8
    img = contact.render_crop(cam, distance, crop_w, crop_h, out)
    bpy.context.scene.cycles.samples = samples
    for i, m in enumerate(saved):
        body.data.materials[i] = m
    sc = bpy.context.scene
    ny = world_to_camera_view(sc, cam, Vector((0, 0, NECK_Z)))[1]
    row = int((1 - ny) * contact.HEIGHT) - (contact.HEIGHT - crop_h) // 2
    mag = (img[..., 0] > 0.6) & (img[..., 2] > 0.6) & (img[..., 1] < 0.3)
    return int(mag[max(row, 0):].sum()), int(mag.sum())


def main():
    def configure(p):
        p.add_argument('--out', required=True)
        p.add_argument('--look', default='day')
        p.add_argument('--bands', default='lodH,lod0,lod1,lod2')
        p.add_argument('--distances', default='close,mid,far')
        p.add_argument('--views', default='front,threeq,back')
        p.add_argument('--strip', action='store_true')
        p.add_argument('--skincheck', action='store_true')
        p.add_argument('--pose', default='')  # clip:frame, e.g. sleep:0
        p.add_argument('--pose-strip', default='')  # a clip name: STRIP_TILES frames of it
        p.add_argument('--lowest', default='sleep:0,lie_down:22,lie_down:33')  # clip:frame list; prints the lowest vertex per band
        p.add_argument('--noshadow', default='eyes,eyelids,brows')  # detail nodes that do not cast in the sheet rig
        p.add_argument('--sun-angle', type=float, default=4.0)  # degrees; the game has one coarse sun shadow

    args = cli.parse_args(configure)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    scene.reset_scene()
    bands = args.bands.split(',')
    assets = cosmonaut.prepare(out / 'maps')
    cosmonaut.make_real_materials(assets)
    cam, lights, look = contact.build_stage(args.look)
    lights['sun'].data.angle = math.radians(args.sun_angle)
    contact.glass_fresnel_edge()
    contact.glass_shadow_passthrough()
    sheet_args = sys.argv[sys.argv.index('--') + 1:]
    if '--out' in sheet_args:
        at = sheet_args.index('--out')
        sheet_args = sheet_args[:at] + sheet_args[at + 2:]  # the output folder is not an input
    digest = contact.sha256_of(SOURCES, ' '.join(sheet_args))
    short = digest[:10]
    nodes = [n for n in cosmonaut.NODES if n != 'hair_03_short_cropped']

    if args.pose or args.pose_strip:
        pose_sheets(args, out, assets, cam, lights, look, digest, short, nodes)
        return

    if args.strip:
        for i, band in enumerate(bands):
            arm, _objs, _stats = cosmonaut.build_character(
                (band,), assets, suffix=f'_{band}', location=((i - (len(bands) - 1) / 2) * STRIP_SPACING, 0, 0),
                nodes=nodes)
            arm.hide_render = True
        tiles = []
        for view, az in contact.VIEWS.items():
            contact.place_rig(cam, lights, look, az, 3.6, (0, 0, contact.FOCUS_Z))
            img = contact.render_crop(cam, 3.6, 1440, 540, out / f'strip_{view}_{args.look}.png')
            tiles.append((f'strip {"/".join(bands)} 3.6 m {view}, {STRIP_SPACING:g} m spacing, sky', img))
        title = [f'cosmonaut LOD strip {"/".join(bands)} look={args.look}', f'inputs sha256 {short}']
        contact.save_srgb(out / f'sheet_strip_{args.look}.png', contact.make_sheet(title, tiles[:1]))
        contact.write_sidecar(out / f'sheet_strip_{args.look}.json',
                              {'sha256': digest, 'args': sheet_args})
        return

    skin = {}
    for band in bands:
        _a, built_objs, _s = cosmonaut.build_character((band,), assets, suffix=f'_{band}', location=(0, 0, 0),
                                                       nodes=nodes)
        for o in built_objs[band]:
            if any(f'__{t}_' in o.name for t in args.noshadow.split(',') if t):
                o.visible_shadow = False
        for o in [o for o in bpy.data.objects if o.type == 'ARMATURE']:
            o.hide_render = True
        for dist_name in args.distances.split(','):
            key = DIST_ALIAS.get(dist_name, dist_name)
            distance, cw, ch, k = contact.DISTANCES[key]
            backdrop = GREY if dist_name == 'fargrey' else None
            tiles = []
            for view in args.views.split(','):
                contact.place_rig(cam, lights, look, contact.VIEWS[view], distance, (0, 0, contact.FOCUS_Z))
                img = contact.render_crop(cam, distance, cw, ch,
                                          out / f'{band}_{dist_name}_{view}_{args.look}_1to1.png', backdrop=backdrop)
                contact.write_sidecar(out / f'{band}_{dist_name}_{view}_{args.look}.json', {
                    'sha256': digest, 'view': view, 'distance_m': distance, 'band': band, 'look': args.look,
                    'crop': [cw, ch], 'zoom': k, 'backdrop': 'mid-tone grey' if backdrop else 'sky'})
                tiles.append((f'{view}  {distance:g} m  x{k}', contact.zoom(img, k)))
                if args.skincheck and dist_name == 'close':
                    skin[f'{band}/{view}'] = skin_pixels(cam, band, distance, cw, ch,
                                                         out / f'{band}_skin_{view}.png')
            bg = 'mid-tone grey backdrop' if backdrop else 'sky backdrop'
            title = [f'cosmonaut {band}  {dist_name} {distance:g} m  look={args.look}  {bg}  crop {cw}x{ch} x{k}',
                     f'inputs sha256 {short}']
            contact.save_srgb(out / f'sheet_{band}_{dist_name}_{args.look}.png', contact.make_sheet(title, tiles))
        for o in [o for o in bpy.data.objects if o.name.endswith(f'_{band}')]:
            bpy.data.objects.remove(o)
    for k2, (below, total) in sorted(skin.items()):
        print(f'SKIN_IN_SUIT_ZONE {k2} below_neck={below} total_body_px={total}')
    print('CONTACT_OK', short)


if __name__ == '__main__':
    main()
