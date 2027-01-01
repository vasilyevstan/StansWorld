"""Face gate (pure numpy): brows, mouth and nose as they appear on each band's head through its own UVs.

The head triangles facing the front are rasterised in the xz plane (0.5 mm grid); each pixel samples the painted atlas
through the band's UVs. Brows and the mouth are then found as connected components of brow-coloured and lip-coloured
pixels. The round-3 painting (dots snapped to lodH vertices) must fail; it runs on every build."""
import numpy as np

from .controls import must_fail

STEP = 0.0005
X0, X1, Z0, Z1 = -0.11, 0.11, 0.86, 1.09
BROW_LEN, MOUTH_W = 0.0784, 0.080  # lod0's geometric brow (4 x 16 mm + 2 radii) and mouth (69 mm + 11 mm) in metres
BROW_ASPECT = 3.0
BROW_TOL, MOUTH_TOL = 0.15, 0.20
NOSE_MIN = 20.0  # colour distance of the nose tint from the forehead skin, 0-255
ARCH_MIN = 0.0025  # brow centre line bows at least 2.5 mm off its chord (real 4.5-5.9 mm at all four bands)
CURVE_MIN = 0.008  # mouth centre line bows at least 8 mm off its chord (real 15.7-16.8 mm)


def render(base, tris, uvs_px):
    """tris (n,3,3) xyz, uvs_px (n,3,2) atlas pixels -> image (H,W,3) float, nan where no head is covered."""
    w, h = int(round((X1 - X0) / STEP)), int(round((Z1 - Z0) / STEP))
    img = np.full((h, w, 3), np.nan, np.float32)
    for t, uv in zip(tris, uvs_px):
        if np.cross(t[1] - t[0], t[2] - t[0])[1] >= 0:  # keep the -Y facing triangles
            continue
        xz = t[:, [0, 2]]
        c0, c1 = int(np.floor((xz[:, 0].min() - X0) / STEP)), int(np.ceil((xz[:, 0].max() - X0) / STEP))
        r0, r1 = int(np.floor((Z1 - xz[:, 1].max()) / STEP)), int(np.ceil((Z1 - xz[:, 1].min()) / STEP))
        c0, c1, r0, r1 = max(c0, 0), min(c1, w - 1), max(r0, 0), min(r1, h - 1)
        if c0 > c1 or r0 > r1:
            continue
        cc, rr = np.meshgrid(np.arange(c0, c1 + 1), np.arange(r0, r1 + 1))
        px, pz = X0 + (cc + 0.5) * STEP, Z1 - (rr + 0.5) * STEP
        m = np.array([[xz[0, 0] - xz[2, 0], xz[1, 0] - xz[2, 0]], [xz[0, 1] - xz[2, 1], xz[1, 1] - xz[2, 1]]])
        det = np.linalg.det(m)
        if abs(det) < 1e-12:
            continue
        inv = np.linalg.inv(m)
        dx, dz = px - xz[2, 0], pz - xz[2, 1]
        l1, l2 = inv[0, 0] * dx + inv[0, 1] * dz, inv[1, 0] * dx + inv[1, 1] * dz
        l3 = 1.0 - l1 - l2
        ok = (l1 >= -1e-6) & (l2 >= -1e-6) & (l3 >= -1e-6)
        if not ok.any():
            continue
        u = l1 * uv[0, 0] + l2 * uv[1, 0] + l3 * uv[2, 0]
        v = l1 * uv[0, 1] + l2 * uv[1, 1] + l3 * uv[2, 1]
        ui = np.clip(np.round(u - 0.5).astype(int), 0, base.shape[1] - 1)
        vi = np.clip(np.round(v - 0.5).astype(int), 0, base.shape[0] - 1)
        img[rr[ok], cc[ok]] = base[vi[ok], ui[ok], :3]
    return img


def components(mask):
    """4-connected components of a boolean mask as a list of (row, col) index arrays."""
    seen = np.zeros_like(mask, bool)
    out = []
    for r, c in zip(*np.nonzero(mask)):
        if seen[r, c]:
            continue
        stack, cells = [(r, c)], []
        seen[r, c] = True
        while stack:
            y, x = stack.pop()
            cells.append((y, x))
            for ny, nx in ((y + 1, x), (y - 1, x), (y, x + 1), (y, x - 1)):
                if 0 <= ny < mask.shape[0] and 0 <= nx < mask.shape[1] and mask[ny, nx] and not seen[ny, nx]:
                    seen[ny, nx] = True
                    stack.append((ny, nx))
        out.append(np.array(cells))
    return out


def _xz(cells):
    return np.stack([X0 + (cells[:, 1] + 0.5) * STEP, Z1 - (cells[:, 0] + 0.5) * STEP], 1)


def bow(along, across, bin_width=0.002):
    """Largest distance (m) of the centre line of a stroke from the straight line through its two ends."""
    along, across = np.asarray(along, float), np.asarray(across, float)
    idx = np.floor((along - along.min()) / bin_width).astype(int)
    xs = np.array([along[idx == i].mean() for i in np.unique(idx)])
    ys = np.array([across[idx == i].mean() for i in np.unique(idx)])
    if len(xs) < 3 or xs[-1] - xs[0] < 1e-9:
        return 0.0
    line = ys[0] + (ys[-1] - ys[0]) * (xs - xs[0]) / (xs[-1] - xs[0])
    return float(np.abs(ys - line).max())


def _near(img, colour, dist):
    return np.nan_to_num(np.linalg.norm(img - np.asarray(colour, np.float32), axis=2), nan=1e9) < dist


def measure(img, hair, lip, skin):
    """Brow and mouth metrics of one rendered face. Colours are 0-255 RGB."""
    zz = Z1 - (np.arange(img.shape[0]) + 0.5) * STEP
    xx = X0 + (np.arange(img.shape[1]) + 0.5) * STEP
    z_of, x_of = zz[:, None] * np.ones((1, img.shape[1])), np.ones((img.shape[0], 1)) * xx[None, :]
    brow_mask = _near(img, hair, 55) & (z_of >= 1.015) & (np.abs(x_of) > 0.015)
    lip_mask = _near(img, lip, 45) & (z_of >= 0.875) & (z_of <= 0.94)
    res = {'brows': []}
    for side in (1, -1):
        comps = [c for c in components(brow_mask & (np.sign(x_of) == side)) if len(c) >= 20]
        if not comps:
            res['brows'].append(None)
            continue
        p = _xz(max(comps, key=len))
        p = p - p.mean(0)
        axis = np.linalg.svd(p, full_matrices=False)[2][0]
        along, across = p @ axis, p @ np.array([-axis[1], axis[0]])
        length, width = np.ptp(along), max(np.ptp(across), STEP)
        res['brows'].append({'length': length, 'aspect': length / width, 'arch': bow(along, across),
                             'x': _xz(max(comps, key=len))[:, 0].mean(), 'z': _xz(max(comps, key=len))[:, 1].mean()})
    lips = [c for c in components(lip_mask) if len(c) >= 10]
    res['mouth_parts'] = len(lips)
    allp = np.vstack([_xz(c) for c in lips]) if lips else np.zeros((1, 2))
    res['mouth_width'] = float(np.ptp(allp[:, 0])) if lips else 0.0
    res['mouth_curve'] = bow(allp[:, 0], allp[:, 1]) if lips else 0.0
    nose = np.nanmean(img[int((Z1 - 0.953) / STEP):int((Z1 - 0.932) / STEP), int((0.0 - 0.009 - X0) / STEP):int((0.009 - X0) / STEP)], axis=(0, 1))
    fore = np.nanmean(img[int((Z1 - 1.012) / STEP):int((Z1 - 1.0) / STEP), int((-0.01 - X0) / STEP):int((0.01 - X0) / STEP)], axis=(0, 1))
    res['nose_dist'] = float(np.linalg.norm(nose - fore)) if not (np.isnan(nose).any() or np.isnan(fore).any()) else 0.0
    res['skin'] = skin
    return res


def check(band, m, need_nose):
    """Failure strings for one band's measurement (empty = pass)."""
    fails = []
    for side, b in zip(('+x', '-x'), m['brows']):
        if b is None:
            fails.append(f'{band} brow {side} missing')
            continue
        if b['aspect'] < BROW_ASPECT:
            fails.append(f'{band} brow {side} aspect {b["aspect"]:.2f} < {BROW_ASPECT}')
        if abs(b['length'] - BROW_LEN) > BROW_TOL * BROW_LEN:
            fails.append(f'{band} brow {side} length {b["length"] * 1000:.1f} mm vs {BROW_LEN * 1000:.1f} +-15%')
        if b['arch'] < ARCH_MIN:
            fails.append(f'{band} brow {side} arch {b["arch"] * 1000:.1f} mm < {ARCH_MIN * 1000:.1f} (a straight bar)')
    if m['mouth_parts'] != 1:
        fails.append(f'{band} mouth is {m["mouth_parts"]} parts, want 1 connected arc')
    if m['mouth_curve'] < CURVE_MIN:
        fails.append(f'{band} mouth curve {m["mouth_curve"] * 1000:.1f} mm < {CURVE_MIN * 1000:.1f} (a straight line, no smile)')
    if abs(m['mouth_width'] - MOUTH_W) > MOUTH_TOL * MOUTH_W:
        fails.append(f'{band} mouth width {m["mouth_width"] * 1000:.1f} mm vs {MOUTH_W * 1000:.1f} +-20%')
    if need_nose and m['nose_dist'] < NOSE_MIN:
        fails.append(f'{band} nose tint {m["nose_dist"]:.1f} < {NOSE_MIN}')
    return fails


def summary(band, m):
    b = [f'{x["length"] * 1000:.0f}mm/{x["aspect"]:.1f}:1/arch{x["arch"] * 1000:.1f}mm' if x else 'none' for x in m['brows']]
    return (f'{band} brows {b[0]} {b[1]} mouth_parts={m["mouth_parts"]} mouth_width={m["mouth_width"] * 1000:.0f}mm '
            f'mouth_curve={m["mouth_curve"] * 1000:.1f}mm nose={m["nose_dist"]:.0f}')


def enforce(band, m, need_nose):
    fails = check(band, m, need_nose)
    assert not fails, fails


def negative_controls():
    """A good face passes; each single defect must be flagged by its own check, through the asserting wrapper."""
    good = {'brows': [{'length': 0.0784, 'aspect': 4.0, 'arch': 0.005}] * 2, 'mouth_parts': 1, 'mouth_width': 0.08,
            'mouth_curve': 0.016, 'nose_dist': 40.0}
    enforce('lod1', good, True)
    cases = {
        'aspect': dict(good, brows=[dict(good['brows'][0], aspect=1.4)] * 2),
        'brow length short': dict(good, brows=[dict(good['brows'][0], length=0.05)] * 2),
        'brow length long': dict(good, brows=[dict(good['brows'][0], length=0.10)] * 2),
        'brow missing': dict(good, brows=[None, good['brows'][0]]),
        'brow straight': dict(good, brows=[good['brows'][0], dict(good['brows'][0], arch=0.0005)]),
        'parts': dict(good, mouth_parts=3),
        'mouth width narrow': dict(good, mouth_width=0.05),
        'mouth width wide': dict(good, mouth_width=0.11),
        'mouth straight': dict(good, mouth_curve=0.001),
        'nose': dict(good, nose_dist=5.0),
    }
    for name, m in cases.items():
        must_fail(enforce, 'lod1', m, True)

    hair, lip, skin = (60, 40, 30), (200, 40, 60), (240, 200, 180)
    img = np.full((int(round((Z1 - Z0) / STEP)), int(round((X1 - X0) / STEP)), 3), skin, np.float32)

    def box(x0, x1, z0, z1, colour):
        img[int((Z1 - z1) / STEP):int((Z1 - z0) / STEP), int((x0 - X0) / STEP):int((x1 - X0) / STEP)] = colour

    box(-0.06, -0.02, 1.030, 1.036, hair)  # only the -x brow is painted; the measurement must not mirror it
    m = measure(img, hair, lip, skin)
    assert m['brows'][0] is None and m['brows'][1] is not None, 'the brow measurement does not tell the two sides apart'

    # straight bars: two 78 mm brows (aspect 13:1) and a straight mouth of the right width, with a nose tint
    img[:] = skin
    box(0.009, 0.087, 1.030, 1.036, hair)
    box(-0.087, -0.009, 1.030, 1.036, hair)
    box(-0.04, 0.04, 0.905, 0.909, lip)
    m = measure(img, hair, lip, skin)
    assert m['brows'][0] and m['brows'][1] and m['mouth_parts'] == 1, 'the straight-bar fixture is not measured'
    must_fail(enforce, 'lod1', dict(m, nose_dist=40.0), True)
    assert m['brows'][0]['arch'] < ARCH_MIN and m['mouth_curve'] < CURVE_MIN, 'straight bars are measured as curved'
