"""Numbers behind the look rules, measured on renders (not on the sheets).

Blender -b --factory-startup --python-exit-code 1 -P measure_look.py -- --out DIR [--bands lodH,lod0]

Prints MEASURE lines:
  lum_step      largest luminance step (0-255) across 3 px along a line 15 mm below each eye (front, 1.5 m)
  eye_mask      3/4 head mask pixel count with the eyeballs shown and hidden (1.5 m crop, dome and ground hidden)
  dome_band     mean luminance of the 3 px band just inside the dome silhouette minus the band just outside
                (head rows only), front and 3/4, 8 m over the sky and 40 m over the mid-tone grey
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
import contact_sheet  # noqa: E402
import cosmonaut  # noqa: E402

LUMA = np.array([0.2126, 0.7152, 0.0722], np.float32)
HEAD_ROWS_Z = 0.90  # the dome band is measured above the rim, on the head


def project(cam, p, cw, ch):
    sc = bpy.context.scene
    v = world_to_camera_view(sc, cam, Vector(p))
    x0, y0 = (contact.WIDTH - cw) // 2, (contact.HEIGHT - ch) // 2
    return v.x * contact.WIDTH - x0, (1 - v.y) * contact.HEIGHT - y0


def lum_step(img, cam, cw, ch):
    """Largest |L(x+3) - L(x)| (0-255) on the line 15 mm below each eyeball, rows averaged over +-2. The window is the
    cheek from 4 mm inside to 30 mm outside the eye centre; the painted mouth corner (x 35-40 mm) is a drawn feature."""
    z = 0.975 - cosmonaut.EYE_RZ - 0.015
    worst = 0.0
    for s in (1, -1):
        xs = []
        for dx in np.linspace(-0.004, 0.03, 35):
            x = s * (cosmonaut.EYE_X + dx)
            xs.append(project(cam, (x, cosmonaut.head_surface_y(x, z), z), cw, ch))
        cols = np.array([p[0] for p in xs])
        row = int(round(np.mean([p[1] for p in xs])))
        lum = (img[row - 2:row + 3] @ LUMA).mean(axis=0) * 255.0
        lo, hi = int(cols.min()), int(cols.max())
        seg = lum[lo:hi + 1]
        worst = max(worst, float(np.abs(seg[3:] - seg[:-3]).max()))
    return worst


def hide(names, state):
    for o in bpy.data.objects:
        if any(n in o.name for n in names):
            o.hide_render = state


def shift(mask, dx, dy):
    out = np.zeros_like(mask)
    h, w = mask.shape
    out[max(dy, 0):h + min(dy, 0), max(dx, 0):w + min(dx, 0)] = mask[max(-dy, 0):h + min(-dy, 0), max(-dx, 0):w + min(-dx, 0)]
    return out


def erode(mask, n):
    out = mask.copy()
    for dx, dy in [(1, 0), (-1, 0), (0, 1), (0, -1)]:
        for k in range(1, n + 1):
            out &= shift(mask, dx * k, dy * k)
    return out


def dilate(mask, n):
    out = mask.copy()
    for dx, dy in [(1, 0), (-1, 0), (0, 1), (0, -1)]:
        for k in range(1, n + 1):
            out |= shift(mask, dx * k, dy * k)
    return out


def dome_band(cam, band, view, dist_name, out_dir, backdrop):
    distance, cw, ch, _k = contact.DISTANCES[contact_sheet.DIST_ALIAS.get(dist_name, dist_name)]
    contact.place_rig(cam, lights, look, contact.VIEWS[view], distance, (0, 0, contact.FOCUS_Z))
    img = contact.render_crop(cam, distance, cw, ch, out_dir / 'm_scene.png', backdrop=backdrop)
    hide(['body_', 'top_', 'bottom_', 'shoes_', 'hair_', 'back_'], True)
    alpha = contact.render_crop(cam, distance, cw, ch, out_dir / 'm_dome.png', with_alpha=True)[..., 3]
    hide(['body_', 'top_', 'bottom_', 'shoes_', 'hair_', 'back_'], False)
    mask = alpha > 0.3  # the glass's own alpha render; its film halo makes lower thresholds overshoot by about 3 px
    rim_row = project(cam, (0, 0, HEAD_ROWS_Z), cw, ch)[1]
    rows = np.arange(ch)[:, None] < rim_row
    inner = mask & ~erode(mask, 3) & rows
    outer = dilate(mask, 3) & ~mask & rows
    lum = img @ LUMA * 255.0
    contact.save_srgb(out_dir / f'dome_dbg_{band}_{view}_{dist_name}.png', np.stack([mask * 1.0, lum / 255.0, inner * 1.0], axis=-1))
    prof = []
    for k in range(-3, 7):  # mean luminance k px inside (k > 0) or outside (k < 0) the silhouette
        ring = (erode(mask, k) & ~erode(mask, k + 1)) if k >= 0 else (dilate(mask, -k) & ~dilate(mask, -k - 1))
        ring &= rows
        prof.append(f'{k}:{lum[ring].mean():.0f}' if ring.any() else f'{k}:-')
    print('PROFILE', band, view, dist_name, ' '.join(prof))
    return float(lum[inner].mean() - lum[outer].mean()), float(lum[inner].mean()), float(lum[outer].mean()), \
        int(inner.sum()), int(outer.sum())


def main():
    global lights, look
    args = cli.parse_args(lambda p: (p.add_argument('--out', required=True), p.add_argument('--bands', default='lodH,lod0')))
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    scene.reset_scene()
    assets = cosmonaut.prepare(out / 'maps')
    cosmonaut.make_real_materials(assets)
    cam, lights, look = contact.build_stage('day')
    lights['sun'].data.angle = math.radians(4.0)
    contact.glass_fresnel_edge()
    contact.glass_shadow_passthrough()
    nodes = [n for n in cosmonaut.NODES if n != 'hair_03_short_cropped']
    for band in args.bands.split(','):
        _a, objs, _s = cosmonaut.build_character((band,), assets, suffix=f'_{band}', nodes=nodes)
        for o in objs[band]:
            if any(f'__{t}_' in o.name for t in ('eyes', 'eyelids', 'brows')):
                o.visible_shadow = False
        for o in bpy.data.objects:
            if o.type == 'ARMATURE':
                o.hide_render = True
        d, cw, ch, _ = contact.DISTANCES['close']
        contact.place_rig(cam, lights, look, contact.VIEWS['front'], d, (0, 0, contact.FOCUS_Z))
        img = contact.render_crop(cam, d, cw, ch, out / 'm_front.png')
        print(f'MEASURE {band} lum_step_15mm_below_eyes={lum_step(img, cam, cw, ch):.1f}')
        if cosmonaut.LEVEL[band] >= 2:
            contact.place_rig(cam, lights, look, contact.VIEWS['threeq'], d, (0, 0, contact.FOCUS_Z))
            hide(['headwear_', 'ground'], True)
            counts, masks = {}, {}
            for label, hidden in (('shown', []), ('hidden', ['__eyes_'])):
                hide(hidden, True)
                a = contact.render_crop(cam, d, cw, ch, out / 'm_mask.png', with_alpha=True)[..., 3]
                hide(hidden, False)
                masks[label] = a > 0.5
                counts[label] = int(masks[label].sum())
            diff = masks['shown'] & ~masks['hidden']
            ys, xs = np.nonzero(diff)
            if len(xs):
                print(f'MEASURE {band} eye_mask_diff_bbox x={xs.min()}..{xs.max()} y={ys.min()}..{ys.max()}')
            vis = np.stack([masks['hidden'] * 0.5] * 3, axis=-1)
            vis[diff] = (1, 0, 0)
            contact.save_srgb(out / f'eye_mask_diff_{band}.png', vis)
            hide(['headwear_'], False)
            print(f'MEASURE {band} eye_mask_px shown={counts["shown"]} hidden={counts["hidden"]} '
                  f'diff={counts["shown"] - counts["hidden"]}')
        for view in ('front', 'threeq'):
            for dist_name, backdrop in (('mid', None), ('far', contact_sheet.GREY)):
                diff, inner, outer, ni, no = dome_band(cam, band, view, dist_name, out, backdrop)
                label = 'sky 8 m' if dist_name == 'mid' else 'grey 40 m'
                print(f'MEASURE {band} dome_band {view} {label}: inside-outside={diff:.1f} '
                      f'(inside {inner:.1f} outside {outer:.1f}, px {ni}/{no})')
        for o in [o for o in bpy.data.objects if o.name.endswith(f'_{band}')]:
            bpy.data.objects.remove(o)
    print('MEASURE_OK')


if __name__ == '__main__':
    main()
