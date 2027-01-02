"""The eyelids of the cosmonaut: half shells of one ellipsoid and a lash ribbon, built closed and turned back about the
eyeball centre until they sit inside the head (nothing shows in bind pose).

The shells sample plain skin texels inside the head island (no island of their own); the lash ribbon uses the old
M1c-1 cap island `295.0` at its old size, so every island rect of the atlas stays where it was.
"""

import math

import numpy as np

from .shapes import Shape, ellipsoid

LID_RADII = (0.0255, 0.031, 0.0375)  # hug the eyeball (0.024, 0.024, 0.036); y clears the iris front (0.027) and highlight (0.0285)
LID_OVERLAP = 5.0  # degrees the two half shells overlap at the closed seam
LID_OPEN = {'up': 90.0, 'lo': 90.0}  # degrees the lids are turned back in bind pose (anything 82 to 98 hides them in the head)
WINDOW = (0.4911, 0.6192, 0.2574, 0.4093)  # u0, u1, v0, v1 of 72 x 72 plain-skin texels inside the head island (scanned)
CAP_LABEL = '295.0'  # the M1c-1 lid cap island: kept at its size for the lash ribbon
CAP_SIZE = {3: (0.07888, 0.02694), 2: (0.07588, 0.02688)}
CAP_QUALITY = 0.952  # island_quality of the cap island as packed (the M1c-1 cap had 0.972); keeps its packed size
LASH = {'half_len': 0.0235, 'sag': 0.002, 'centre_w': 0.0033, 'end_w': 0.0012, 'lift': 0.0003}
LASH_SEGMENTS = {3: 32, 2: 12}
SKIN_RULES = {
    'lid_up_l': (['j22_lid_up_l'], None),
    'lid_up_r': (['j24_lid_up_r'], None),
    'lid_lo_l': (['j23_lid_lo_l'], None),
    'lid_lo_r': (['j25_lid_lo_r'], None),
}


def lid_angle(which):
    return math.radians(LID_OPEN[which]) * (-1 if which == 'up' else 1)


def lid_axes(which):
    """Local axes of a lid shell built closed and turned back by LID_OPEN about the eyeball centre (x axis)."""
    c, s = math.cos(lid_angle(which)), math.sin(lid_angle(which))
    return np.array([[1.0, 0.0, 0.0], [0.0, c, s], [0.0, -s, c]])


def lid_shells(shape, centre, side, seg, rings, head_label, head_size):
    """Both shells of one eye, mapped onto the plain-skin window of the head island."""
    u0, u1, v0, v1 = WINDOW
    for which, tag, phi in (('up', f'lid_up_{side}', (-LID_OVERLAP, 90.0)), ('lo', f'lid_lo_{side}', (-90.0, LID_OVERLAP))):
        t = Shape()
        ellipsoid(t, centre, LID_RADII, seg, rings, 'skin', tag, axes=lid_axes(which), phi=phi, share=(head_label, head_size))
        t.uvs = [[(u0 + (u1 - u0) * u, v0 + (v1 - v0) * v) for u, v in face] for face in t.uvs]
        shape.merge(t)


def lash_ribbon(shape, centre, side, level):
    """A thin dark ribbon on the closed seam of the upper lid: sags in the middle, wider at the centre."""
    n = LASH_SEGMENTS.get(level, LASH_SEGMENTS[2])
    cx, cy, cz = centre
    rx, ry, rz = LID_RADII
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
    area = 0.0
    faces = []
    for i in range(n):
        f = (2 * i, 2 * i + 1, 2 * i + 3, 2 * i + 2)
        faces.append(f)
        p0, p1, p2, p3 = (verts[j] for j in f)
        area += 0.5 * (np.linalg.norm(np.cross(p1 - p0, p2 - p0)) + np.linalg.norm(np.cross(p2 - p0, p3 - p0)))
    w, h = CAP_SIZE.get(level, CAP_SIZE[2])
    kk = math.sqrt(CAP_QUALITY ** 2 * area / (w * h))  # the uv area of each ribbon, as a fraction of its island
    ka, kb = kk * 1.4, kk / 1.4
    uvs = []
    for i in range(n):
        ua, ub = 0.5 + ka * (i / n - 0.5), 0.5 + ka * ((i + 1) / n - 0.5)
        uvs.append([(ua, 0.5 + kb / 2), (ua, 0.5 - kb / 2), (ub, 0.5 - kb / 2), (ub, 0.5 + kb / 2)])
    shape.add(verts, faces, 'hair', f'lid_up_{side}', uvs=uvs, label=CAP_LABEL, size=(w, h))
