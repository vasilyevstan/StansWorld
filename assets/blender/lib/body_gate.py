"""Body-visibility gate (pure numpy): no body (skin) pixel is visible below the neck at the coarse bands.

A small orthographic z-buffer draws every opaque mesh of a band (body triangles carry id 1, everything else id 0) as
seen from the front and from a 40 degree three-quarter view; the count is the number of pixels whose nearest surface
is the body below the suit collar. Both sides of every triangle are drawn, like the sheets.
"""
import math

import numpy as np

PIXEL = 0.002  # metres
NECK_Z = 0.77
LAST = None  # debug hook: list filled with the (x, z) of visible body pixels
VIEWS = {'front': (0.0,), 'threeq': (40.0, -40.0)}


def fan(points, faces):
    """Triangles (n, 3, 3) of polygon faces."""
    tris = []
    for f in faces:
        for k in range(1, len(f) - 1):
            tris.append((points[f[0]], points[f[k]], points[f[k + 1]]))
    return np.array(tris, float).reshape(-1, 3, 3)


def visible_body_pixels(body_tris, other_tris, azimuth_deg, neck_z=NECK_Z, pixel=PIXEL):
    """Body pixels below the neck whose nearest surface (camera at -y, turned by the azimuth) is the body."""
    a = math.radians(azimuth_deg)
    rot = np.array([[math.cos(a), -math.sin(a), 0.0], [math.sin(a), math.cos(a), 0.0], [0.0, 0.0, 1.0]])
    groups = [(np.asarray(t, float).reshape(-1, 3, 3) @ rot.T, i) for t, i in ((other_tris, 0), (body_tris, 1))]
    allv = np.vstack([g.reshape(-1, 3) for g, _ in groups])
    x0, x1, z1 = allv[:, 0].min() - pixel, allv[:, 0].max() + pixel, neck_z
    z0 = allv[:, 2].min() - pixel
    w, h = int((x1 - x0) / pixel) + 1, int((z1 - z0) / pixel) + 1
    depth = np.full((h, w), np.inf)
    owner = np.zeros((h, w), np.int8)
    for tris, ident in groups:
        for t in tris:
            su, sv, d = (t[:, 0] - x0) / pixel, (t[:, 2] - z0) / pixel, t[:, 1]
            u0, u1 = max(int(math.floor(su.min())), 0), min(int(math.ceil(su.max())), w - 1)
            v0, v1 = max(int(math.floor(sv.min())), 0), min(int(math.ceil(sv.max())), h - 1)
            if u0 > u1 or v0 > v1:
                continue
            den = (sv[1] - sv[2]) * (su[0] - su[2]) + (su[2] - su[1]) * (sv[0] - sv[2])
            if abs(den) < 1e-12:
                continue
            uu, vv = np.meshgrid(np.arange(u0, u1 + 1) + 0.5, np.arange(v0, v1 + 1) + 0.5)
            l0 = ((sv[1] - sv[2]) * (uu - su[2]) + (su[2] - su[1]) * (vv - sv[2])) / den
            l1 = ((sv[2] - sv[0]) * (uu - su[2]) + (su[0] - su[2]) * (vv - sv[2])) / den
            l2 = 1.0 - l0 - l1
            inside = (l0 >= -1e-9) & (l1 >= -1e-9) & (l2 >= -1e-9)
            z = l0 * d[0] + l1 * d[1] + l2 * d[2]
            cur = depth[v0:v1 + 1, u0:u1 + 1]
            win = inside & (z < cur - 1e-6)  # the nearer surface wins by more than float noise; no tie band
            cur[win] = z[win]
            owner[v0:v1 + 1, u0:u1 + 1][win] = ident
    vis = (owner == 1) & (depth < np.inf)
    if LAST is not None:
        ys, xs = np.nonzero(vis)
        LAST[:] = [(round(x0 + x * pixel, 3), round(z0 + y * pixel, 3)) for x, y in zip(xs, ys)]
    return int(vis.sum())


def worst_body_pixels(body_tris, other_tris, view):
    return max(visible_body_pixels(body_tris, other_tris, az) for az in VIEWS[view])


def _quad(x0, x1, z0, z1, y):
    a, b, c, d = (x0, y, z0), (x1, y, z0), (x1, y, z1), (x0, y, z1)
    return np.array([(a, b, c), (a, c, d)], float)


def negative_controls():
    """Synthetic scenes: a 3/4-only leak, and a 6 mm slit, must be seen; a fully covered body must not."""
    body = _quad(-0.05, 0.05, 0.2, 0.4, 0.0)
    cover = _quad(-0.05, 0.05, 0.15, 0.45, -0.1)
    assert worst_body_pixels(body, cover, 'front') == 0, 'a fully covered body is reported visible'
    assert worst_body_pixels(body, cover, 'threeq') > 0, 'a leak seen only in the 3/4 view is missed'
    slit = np.vstack([_quad(-0.06, -0.003, 0.15, 0.45, -0.1), _quad(0.003, 0.06, 0.15, 0.45, -0.1)])
    assert worst_body_pixels(body, slit, 'front') > 0, 'a 6 mm slit in front of the body is missed'
    # skin only 3 mm in front of its cover (inside the old 4 mm tie band) is visible in both views
    patch = _quad(-0.05, 0.05, 0.2, 0.4, -0.103)
    thin_cover = _quad(-0.06, 0.06, 0.15, 0.45, -0.1)
    for view in VIEWS:
        assert worst_body_pixels(patch, thin_cover, view) > 0, f'skin 3 mm in front of its cover is missed in the {view} view'
