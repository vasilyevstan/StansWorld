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

SOURCES = [ROOT / 'characters' / 'cosmonaut.py', ROOT / 'lib' / 'rigspec.py', ROOT / 'lib' / 'shapes.py',
           ROOT / 'lib' / 'atlas.py', ROOT / 'lib' / 'contact.py', ROOT / 'contact_sheet.py',
           ROOT / 'characters' / 'humanoid_rig.json']
GREY = 0.46
NECK_Z = 0.77  # top of the suit collar
STRIP_SPACING = 1.0
DIST_ALIAS = {'fargrey': 'far'}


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
