"""Render contact sheets for the cosmonaut.

Blender -b --factory-startup --python-exit-code 1 -P contact_sheet.py -- --out DIR [--look day|dusk]
    [--bands lodH,lod0] [--distances close,mid,far] [--views front,threeq,back] [--strip]
"""

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'characters'))

import bpy  # noqa: E402
import numpy as np  # noqa: E402

from lib import cli, contact, scene  # noqa: E402
import cosmonaut  # noqa: E402

SOURCES = [ROOT / 'characters' / 'cosmonaut.py', ROOT / 'lib' / 'rigspec.py', ROOT / 'lib' / 'shapes.py',
           ROOT / 'lib' / 'contact.py', ROOT / 'contact_sheet.py', ROOT / 'characters' / 'humanoid_rig.json']


def main():
    def configure(p):
        p.add_argument('--out', required=True)
        p.add_argument('--look', default='day')
        p.add_argument('--bands', default='lodH,lod0')
        p.add_argument('--distances', default='close,mid,far')
        p.add_argument('--views', default='front,threeq,back')
        p.add_argument('--strip', action='store_true')

    args = cli.parse_args(configure)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    scene.reset_scene()
    bands = args.bands.split(',')
    mats = cosmonaut.make_materials()
    cam, lights, look = contact.build_stage(args.look)
    contact.glass_shadow_passthrough()
    digest = contact.sha256_of(SOURCES, ' '.join(sys.argv[sys.argv.index('--') + 1:]))
    short = digest[:10]

    if args.strip:
        arms = []
        for i, band in enumerate(bands):
            arm, _objs, _stats = cosmonaut.build_character((band,), mats, suffix=f'_{band}', location=((i - (len(bands) - 1) / 2) * 0.7, 0, 0))
            arm.hide_render = True
        focus = (0, 0, contact.FOCUS_Z)
        tiles = []
        for view, az in contact.VIEWS.items():
            contact.place_rig(cam, lights, look, az, 3.2, focus)
            img = contact.render_crop(cam, 3.2, 1440, 720, out / f'strip_{view}_{args.look}.png')
            tiles.append((f'strip {"/".join(bands)} 3.2m {view}', img))
        sheet = contact.make_sheet([f'cosmonaut LOD strip {"/".join(bands)} look={args.look}', f'inputs sha256 {short}'], tiles[:1])
        contact.save_srgb(out / f'sheet_strip_{args.look}.png', sheet)
        contact.write_sidecar(out / f'sheet_strip_{args.look}.json', {'sha256': digest, 'args': sys.argv[sys.argv.index('--') + 1:]})
        return

    for band in bands:
        cosmonaut.build_character((band,), mats, suffix=f'_{band}', location=(0, 0, 0))
        for name in [o.name for o in bpy.data.objects if o.type == 'ARMATURE']:
            bpy.data.objects[name].hide_render = True
        for dist_name in args.distances.split(','):
            distance, cw, ch, k = contact.DISTANCES[dist_name]
            tiles = []
            for view in args.views.split(','):
                contact.place_rig(cam, lights, look, contact.VIEWS[view], distance, (0, 0, contact.FOCUS_Z))
                img = contact.render_crop(cam, distance, cw, ch, out / f'{band}_{dist_name}_{view}_{args.look}_1to1.png')
                contact.write_sidecar(out / f'{band}_{dist_name}_{view}_{args.look}.json', {'sha256': digest, 'view': view, 'distance_m': distance, 'band': band, 'look': args.look, 'crop': [cw, ch], 'zoom': k})
                tiles.append((f'{view}  {distance:g} m  x{k}', contact.zoom(img, k)))
            title = [f'cosmonaut {band}  {dist_name} {distance:g} m  look={args.look}  crop {cw}x{ch} x{k}',
                     f'inputs sha256 {short}']
            contact.save_srgb(out / f'sheet_{band}_{dist_name}_{args.look}.png', contact.make_sheet(title, tiles))
        # next band must not share the stage with this one
        for o in [o for o in bpy.data.objects if o.name.endswith(f'_{band}')]:
            bpy.data.objects.remove(o)
    print('CONTACT_OK', short)


if __name__ == '__main__':
    main()
