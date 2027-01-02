"""Blockout sheets of the two Small Cosmonaut bodies side by side, and their measured proportions.

Blender -b --factory-startup --python-exit-code 1 -P body_sheet.py -- --out DIR [--look day] [--bands lodH,lod0]
    [--sheets close:lodH,mid:lod0,far:lod0] [--views front,threeq,back] [--measure]

Both bodies stand in one scene, 0.9 m apart along the camera's right axis; a view turns each body about its own
origin, so the camera and the light rig stay where contact_sheet.py puts them (male left, female right). `--measure`
prints the widths and heights of the posed-free bind pose (from the built meshes) and the silhouette areas and the
symmetric difference of the two silhouettes at 8 m and 40 m (alpha of a transparent film, front and three-quarter).
"""

import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'characters'))

import bpy  # noqa: E402
import numpy as np  # noqa: E402

from lib import cli, contact, rigspec, scene  # noqa: E402
import cosmonaut  # noqa: E402

SPACING = 0.9
# name: (distance m, crop w, crop h, zoom); wider than contact.DISTANCES so two bodies fit
DIST = {'close': (1.5, 1500, 1000, 1), 'mid': (8.0, 320, 200, 3), 'far': (40.0, 80, 48, 10)}
SLICES = {'shoulder': 0.69, 'chest': 0.60, 'waist': 0.50, 'hip': 0.40, 'thigh': 0.28, 'knee': 0.20}


def build_pair(band, assets, nodes):
    pair = {}
    for body, x in (('male', -SPACING / 2), ('female', SPACING / 2)):
        arm, objs, _stats = cosmonaut.build_character((band,), assets, suffix=f'_{body}_{band}', location=(x, 0, 0),
                                                      nodes=nodes, body=body)
        arm.hide_render = True
        for o in objs[band]:
            if any(f'__{t}_' in o.name for t in ('eyes', 'eyelids', 'brows')):
                o.visible_shadow = False
        root = bpy.data.objects[f'Parts_{body}_{band}']
        pair[body] = (arm, root, objs[band], x)
    return pair


def turn(pair, azimuth):
    for arm, root, _objs, x in pair.values():
        for o in (arm, root):
            o.rotation_euler = (0.0, 0.0, -math.radians(azimuth))


def remove_pair(pair):
    for arm, root, objs, _x in pair.values():
        for o in objs:
            bpy.data.objects.remove(o)


def slice_widths(band, nodes):
    """Half extent in x (mm) of every body's built points at the named heights (full silhouette and suit torso only)."""
    rows = {}
    for body in ('male', 'female'):
        rigspec.use_body(body)
        parts = cosmonaut.build_parts(band, nodes)
        whole, torso = {}, {}
        for node, out in parts.items():
            if node in ('hair_03_short', 'hair_03_short_cropped', 'headwear_01_cosmonaut_dome'):
                continue
            for shape in [out.main, *out.det.values()]:
                pts = shape.points()
                tags = np.array([t if t is not None else 'torso' for t in shape.vtags], dtype=object)
                for name, z in SLICES.items():
                    sel = np.abs(pts[:, 2] - z) < 0.012
                    if sel.any():
                        whole[name] = max(whole.get(name, 0.0), float(np.abs(pts[sel][:, 0]).max()))
                    sel_t = sel & (tags == 'torso') & (node == 'top_01_cosmonaut_suit') & (shape is out.main)
                    if sel_t.any():
                        torso[name] = max(torso.get(name, 0.0), float(np.abs(pts[sel_t][:, 0]).max()))
        rows[body] = (whole, torso)
    return rows


def silhouettes(pair, cam, lights, look, distance, azimuth, crop):
    """Alpha masks of each body alone (the other is hidden) at a distance and view."""
    masks = {}
    cw, ch = crop
    for body, (arm, root, objs, x) in pair.items():
        for other, (_a, _r, objs2, _x2) in pair.items():
            for o in objs2:
                o.hide_render = other != body
        a, r = arm, root
        saved = a.location.copy()
        for o in (a, r):
            o.location = (0.0, 0.0, 0.0)
            o.rotation_euler = (0.0, 0.0, -math.radians(azimuth))
        contact.place_rig(cam, lights, look, 0.0, distance, (0, 0, contact.FOCUS_Z))
        img = contact.render_crop(cam, distance, cw, ch, Path(bpy.app.tempdir) / 'sil.png', with_alpha=True)
        masks[body] = np.flipud(img)[..., 3] > 0.5
        for o in (a, r):
            o.location = saved
    for _a, _r, objs, _x in pair.values():
        for o in objs:
            o.hide_render = False
    return masks


def main():
    def configure(p):
        p.add_argument('--out', required=True)
        p.add_argument('--look', default='day')
        p.add_argument('--sheets', default='close:lodH,close:lod0,mid:lod0,far:lod0')
        p.add_argument('--views', default='front,threeq,back')
        p.add_argument('--measure', action='store_true')

    args = cli.parse_args(configure)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    scene.reset_scene()
    assets = cosmonaut.prepare(out / 'maps')
    cosmonaut.make_real_materials(assets)
    cam, lights, look = contact.build_stage(args.look)
    contact.glass_fresnel_edge()
    contact.glass_shadow_passthrough()
    nodes = [n for n in cosmonaut.NODES if n != 'hair_03_short_cropped']
    short = contact.sha256_of([ROOT / 'characters' / 'cosmonaut.py', ROOT / 'lib' / 'bodies.py', ROOT / 'lib' / 'rigspec.py',
                               ROOT / 'body_sheet.py'], ' '.join(sys.argv[sys.argv.index('--') + 1:]))[:10]
    wanted = {}
    for item in args.sheets.split(','):
        dist, band = item.split(':')
        wanted.setdefault(band, []).append(dist)
    for band, dists in wanted.items():
        pair = build_pair(band, assets, nodes)
        for dist in dists:
            distance, cw, ch, k = DIST[dist]
            tiles = []
            for view in args.views.split(','):
                turn(pair, contact.VIEWS[view])
                contact.place_rig(cam, lights, look, 0.0, distance, (0, 0, contact.FOCUS_Z))
                img = contact.render_crop(cam, distance, cw, ch, out / f'{band}_{dist}_{view}_{args.look}_1to1.png')
                tiles.append((f'{view}  {distance:g} m  x{k}  (male left, female right)', contact.zoom(img, k)))
            title = [f'cosmonaut bodies {band}  {dist} {distance:g} m  look={args.look}', f'inputs sha256 {short}']
            contact.save_srgb(out / f'sheet_{band}_{dist}_{args.look}.png', contact.make_sheet(title, tiles))
        if args.measure and band == 'lod0':
            for dist, crop in (('mid', (240, 200)), ('far', (60, 60))):
                for view in ('front', 'threeq'):
                    m = silhouettes(pair, cam, lights, look, DIST[dist][0], contact.VIEWS[view], crop)
                    a, b = m['male'], m['female']
                    print(f'SILHOUETTE {dist} {view} male={int(a.sum())} px female={int(b.sum())} px '
                          f'xor={int((a ^ b).sum())} px ({(a ^ b).sum() / max(a.sum(), 1):.1%} of male) '
                          f'male_w={int(a.any(axis=0).sum())} female_w={int(b.any(axis=0).sum())} px')
        remove_pair(pair)
    if args.measure:
        for band in ('lodH', 'lod0'):
            rows = slice_widths(band, nodes)
            for name in SLICES:
                mw, fw = rows['male'][0].get(name, 0) * 2000, rows['female'][0].get(name, 0) * 2000
                mt, ft = rows['male'][1].get(name), rows['female'][1].get(name)
                torso = '' if mt is None or ft is None else f' suit-torso male={mt * 2000:.0f} female={ft * 2000:.0f} ({ft / mt - 1:+.1%})'
                print(f'WIDTH {band} {name} z={SLICES[name]:.2f}: silhouette male={mw:.0f} mm female={fw:.0f} mm ({fw / mw - 1:+.1%}){torso}')
    print('BODY_SHEET_OK', short)


if __name__ == '__main__':
    main()
