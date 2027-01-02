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


LOD1_COLS = (-27.5, 2.2, 20.0)  # mm from the eye centre, outward positive; the painted iris reaches -26.6 inward on the right eye's stretched lod1 UVs; the middle column follows the slanted crease between two lod1 skin facets
LOD1_CREASE = (2.4, 0.105)  # the crease column sits at dx = 2.4 + 0.105 * h (the meridian edge of the lod1 head grid)
LOD1_SEAM = (-0.5, -0.5, 3.0)  # mm, per column: the height where the two halves meet at the closed key (higher outboard, where the skin falls away and a hidden sheet must start higher)
LOD1_ROWS = {'up': (None, 9.0, 20.0), 'lo': (-20.0, -9.0, None)}
LOD1_FRONT = 0.6  # mm the closed sheet stands in front of the skin
LOD1_CLEAR = 0.4  # mm behind the skin wanted for every bind vertex (the rule is 0.3)
LOD1_WEIGHTS = (1.0, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1)


def _lod1_bind(c, which, w):
    """Bind position (y, z in mm from the pivot) of a vertex that must reach closed position c when it follows its lid joint with weight w."""
    a = math.radians(PATH_KEYS[-1][0 if which == 'up' else 1])
    ca, sa = math.cos(a), math.sin(a)
    r = np.array([[ca, -sa], [sa, ca]]) if which == 'up' else np.array([[ca, sa], [-sa, ca]])
    m = (1.0 - w) * np.eye(2) + w * r
    return np.linalg.solve(m, np.asarray(c, float))


def lod1_patches(shape, centre, side, skin, head_label, head_size):
    """Two hidden skin patches per eye for lod1: 3 x 3 vertices and 8 triangles per half, closed design (dx, h) in front of the lod1 skin.

    `skin(dx, h)` is the front skin offset in mm from the pivot plane (positive = behind it). Each vertex keeps the largest
    lid-joint weight whose bind position lies LOD1_CLEAR behind the skin (the rest goes to the head); the skin is convex, so
    that keeps every triangle inside the head. Returns one record per half.
    """
    cx, cy, cz = centre
    sx = 1.0 if side == 'l' else -1.0
    u0, u1, v0, v1 = WINDOW
    records = []
    for which in ('up', 'lo'):
        joint_tag = f'lid_{which}_{side}'
        verts, vtags, closed, rec = [], [], [], {'which': which, 'w': [], 'clear': []}
        for ri, h_row in enumerate(LOD1_ROWS[which]):
            for ci, dx in enumerate(LOD1_COLS):
                h = LOD1_SEAM[ci] if h_row is None else h_row
                if ci == 1:
                    dx = LOD1_CREASE[0] + LOD1_CREASE[1] * h
                s = skin(dx, h)
                c = (s - LOD1_FRONT, h)
                for w in LOD1_WEIGHTS:
                    yb, zb = _lod1_bind(c, which, w)
                    sb = skin(dx, zb)
                    if sb is not None and yb - sb >= LOD1_CLEAR:
                        break
                else:
                    raise SystemExit(f'lod1 lid patch {joint_tag}: no weight hides the vertex at dx {dx} h {h} (skin {s}, closed {c}, bind at w=1 {_lod1_bind(c, which, 1.0)}, skin there {skin(dx, _lod1_bind(c, which, 1.0)[1])})')
                verts.append((cx + sx * dx / 1000.0, cy + yb / 1000.0, cz + zb / 1000.0))
                closed.append((sx * dx, c[0], c[1]))
                vtags.append(joint_tag if w == 1.0 else f'{joint_tag}@{w:.1f}')
                rec['w'].append(w)
                rec['clear'].append(yb - sb)
        rec['closed'] = closed
        faces = []
        for i in range(2):
            for j in range(2):
                a, b, c2, d = 3 * i + j, 3 * i + j + 1, 3 * (i + 1) + j + 1, 3 * (i + 1) + j
                for tri in ((a, b, c2), (a, c2, d)):
                    p = np.array([closed[k] for k in tri])
                    n_y = np.cross(p[1] - p[0], p[2] - p[0])[1]
                    faces.append(tri if n_y < 0 else (tri[0], tri[2], tri[1]))
        uvs = []
        for f in faces:
            uvs.append([(u0 + (u1 - u0) * (k % 3) / 2.0, v0 + (v1 - v0) * (k // 3) / 2.0) for k in f])
        base = shape.count
        shape.add(np.array(verts), faces, 'skin', 'head', uvs=uvs, label=head_label, size=head_size)  # face tag = body region; the vertex tags carry the lid weights
        shape.vtags[base:base + len(verts)] = vtags
        records.append(rec)
        print(f'LID1 patch {joint_tag}: tris {len(faces)}, min bind clearance {min(rec["clear"]):.2f} mm, weights {rec["w"]}', flush=True)
    return records
