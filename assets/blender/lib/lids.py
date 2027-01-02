"""The closing eyelids of the cosmonaut, added on top of the M1c-1 cap arch (which stays exactly as built): two half
shells per eye plus a lash ribbon, all built closed and turned back about the eyeball centre until they sit inside the
head (nothing of them shows in bind pose).

The shells sample plain skin texels inside the head island; the lash samples existing dark hair texels inside the
brow island. No island of their own, so the atlas stays byte-identical to M1c-1.
"""

import math

import numpy as np

from .shapes import Shape, ellipsoid

RADII = {'up': (0.0235, 0.031, 0.0375), 'lo': (0.0235, 0.032, 0.038)}  # eyeball is (0.024, 0.024, 0.036); x < 0.024 hides the lateral rims in bind
COARSE = {3: (1.0, 1.0, 1.0), 2: (0.97, 1.11, 1.02)}  # lod0 scales of the shell radii: y = 1 / cos(half a facet) keeps the closed lid in front of the catch-light, z keeps the eyeball covered, x 0.97 keeps the finer facets' lateral rims out of the bind pose
LID_OVERLAP = 5.0  # degrees the two half shells overlap at the closed seam
LID_OPEN = {'up': 90.0, 'lo': 90.0}  # degrees the lids are turned back in bind pose
WINDOW = (0.4911, 0.6192, 0.2574, 0.4093)  # u0, u1, v0, v1 of 72 x 72 plain-skin texels inside the head island
LASH_WINDOW = (0.2778, 0.7222, 0.3, 0.5667)  # u0, u1, v0, v1 of 16 x 16 dark hair texels inside the brow island
LASH = {'half_len': 0.019, 'sag': 0.002, 'centre_w': 0.0033, 'end_w': 0.0012, 'lift': 0.0003}
LASH_SEGMENTS = {3: 32, 2: 12}
SHELL_GRID = {3: None, 2: (12, 5)}  # (segments, rings) of a lod0 half shell; None takes the caller's grid; the back half is culled, so the front is twice as fine for the same triangles
CULL = {2: 0.0}  # lod0 drops the faces whose centre lies behind the eyeball centre plane (fraction of the y radius)
SKIN_RULES = {
    'lid_up_l': (['j22_lid_up_l'], None),
    'lid_up_r': (['j24_lid_up_r'], None),
    'lid_lo_l': (['j23_lid_lo_l'], None),
    'lid_lo_r': (['j25_lid_lo_r'], None),
}


PATH_KEYS = ((0.0, 0.0), (30.0, 20.0), (60.0, 63.0), (75.0, 70.0), (90.0, 75.0))  # (upper, lower) degrees at alpha 0, 1/4, 1/2, 3/4, 1; the lower lid leads from the second key on


def lid_angles(alpha):
    """(upper, lower) lid rotation in degrees for a closing amount alpha, 0 open to 1 closed: piecewise linear, monotone, one pair for every band."""
    a = min(1.0, max(0.0, float(alpha))) * (len(PATH_KEYS) - 1)
    i = min(int(a), len(PATH_KEYS) - 2)
    f = a - i
    (u0, l0), (u1, l1) = PATH_KEYS[i], PATH_KEYS[i + 1]
    return u0 + (u1 - u0) * f, l0 + (l1 - l0) * f


def lid_angle(which):
    return math.radians(LID_OPEN[which]) * (-1 if which == 'up' else 1)


def lid_axes(which):
    """Local axes of a lid shell built closed and turned back by LID_OPEN about the eyeball centre (x axis)."""
    c, s = math.cos(lid_angle(which)), math.sin(lid_angle(which))
    return np.array([[1.0, 0.0, 0.0], [0.0, c, s], [0.0, -s, c]])


def _cull_back(t, centre, y_axis, limit):
    """Drop the faces behind the eyeball (local y beyond `limit`): they are inside the head in every pose; compact the vertices."""
    pts = t.points()
    keep = [i for i, f in enumerate(t.faces) if float((pts[list(f)].mean(axis=0) - np.asarray(centre)) @ y_axis) <= limit]
    used = sorted({v for i in keep for v in t.faces[i]})
    remap = {v: k for k, v in enumerate(used)}
    out = Shape()
    label = t.labels[0]
    out.add(pts[used], [tuple(remap[v] for v in t.faces[i]) for i in keep], t.mats[0], t.tags[0], uvs=[t.uvs[i] for i in keep], label=label, size=(t.islands[label]['w'], t.islands[label]['h']))
    out.vtags = [t.vtags[v] for v in used]
    return out


def lid_shells(shape, centre, side, seg, rings, head_label, head_size, level=3):
    """Both shells of one eye, mapped onto the plain-skin window of the head island."""
    u0, u1, v0, v1 = WINDOW
    seg, rings = SHELL_GRID.get(level) or (seg, rings)
    for which, tag, phi in (('up', f'lid_up_{side}', (-LID_OVERLAP, 90.0)), ('lo', f'lid_lo_{side}', (-90.0, LID_OVERLAP))):
        t = Shape()
        kx, ky, kz = COARSE.get(level, (1.0, 1.0, 1.0))
        ellipsoid(t, centre, (RADII[which][0] * kx, RADII[which][1] * ky, RADII[which][2] * kz), seg, rings, 'skin', tag, axes=lid_axes(which), phi=phi, share=(head_label, head_size))
        t.uvs = [[(u0 + (u1 - u0) * u, v0 + (v1 - v0) * v) for u, v in face] for face in t.uvs]
        if level in CULL:
            t = _cull_back(t, centre, lid_axes(which)[1], CULL[level] * RADII[which][1])
        shape.merge(t)


def lash_ribbon(shape, centre, side, level, brows, brow_label):
    """A thin dark ribbon on the closed seam of the upper lid: sags in the middle, wider at the centre."""
    n = LASH_SEGMENTS.get(level, LASH_SEGMENTS[2])
    cx, cy, cz = centre
    rx, ry, rz = RADII['up']
    ry *= COARSE.get(level, (1.0, 1.0, 1.0))[1]
    a = lid_angle('up')
    c, s = math.cos(a), math.sin(a)
    rows = []
    for i in range(n + 1):
        t = -1.0 + 2.0 * i / n
        k = 1.0 - t * t
        half = 0.5 * (LASH['end_w'] + (LASH['centre_w'] - LASH['end_w']) * k)
        zc = -LASH['sag'] * k
        pair = []
        for dz in (zc + half, zc - half):
            dx = t * LASH['half_len']
            dy = -ry * math.sqrt(max(0.0, 1.0 - (dx / rx) ** 2 - (dz / rz) ** 2)) - LASH['lift']
            pair.append((cx + dx, cy + dy * c - dz * s, cz + dy * s + dz * c))
        rows.append(pair)
    verts = np.array([p for pair in rows for p in pair])
    faces = [(2 * i, 2 * i + 1, 2 * i + 3, 2 * i + 2) for i in range(n)]
    u0, u1, v0, v1 = LASH_WINDOW
    uvs = []
    for i in range(n):
        ua, ub = u0 + (u1 - u0) * i / n, u0 + (u1 - u0) * (i + 1) / n
        uvs.append([(ua, v1), (ua, v0), (ub, v0), (ub, v1)])
    isl = brows.islands[brow_label]
    shape.add(verts, faces, 'hair', f'lid_up_{side}', uvs=uvs, label=brow_label, size=(isl['w'], isl['h']))
