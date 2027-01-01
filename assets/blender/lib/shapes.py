"""Procedural mesh primitives for the character builders (numpy in, plain vertex/face lists out).

Every primitive appends to a `Shape` and returns nothing; a `Shape` keeps, per face, a material
name and a tag (for the body: its region), and can be turned into a Blender mesh. Winding is
produced outward by construction, so closed pieces never need a normal recalculation.
"""

import math

import numpy as np


def unit(v):
    v = np.asarray(v, dtype=float)
    n = np.linalg.norm(v)
    return v / n if n > 1e-12 else v


def basis_from(axis, front):
    """Two unit vectors (ax, ay) perpendicular to `axis`, ax pointing as `front` does."""
    a = unit(axis)
    f = np.asarray(front, dtype=float)
    ax = unit(f - (f @ a) * a)
    ay = np.cross(a, ax)
    return ax, unit(ay)


class Shape:
    def __init__(self):
        self.verts = []  # list of (n, 3) arrays
        self.vtags = []  # one tag per vertex (drives the skin rule)
        self.count = 0
        self.faces = []
        self.mats = []
        self.tags = []

    def add(self, verts, faces, mat, tag=None):
        verts = np.asarray(verts, dtype=float)
        self.verts.append(verts)
        self.vtags.extend([tag] * len(verts))
        self.faces.extend([tuple(int(i) + self.count for i in f) for f in faces])
        self.mats.extend([mat] * len(faces))
        self.tags.extend([tag] * len(faces))
        self.count += len(verts)

    def merge(self, other):
        base = self.count
        self.verts.append(other.points())
        self.vtags.extend(other.vtags)
        self.faces.extend([tuple(i + base for i in f) for f in other.faces])
        self.mats.extend(other.mats)
        self.tags.extend(other.tags)
        self.count += other.count

    def points(self):
        return np.concatenate(self.verts) if self.verts else np.zeros((0, 3))

    def set_points(self, pts):
        self.verts = [np.asarray(pts, dtype=float)]

    def triangles(self):
        return sum(len(f) - 2 for f in self.faces)


def _ring(centre, ax, ay, rx, ry, seg, p):
    t = np.arange(seg) * (2 * math.pi / seg)
    c, s = np.cos(t), np.sin(t)
    e = 2.0 / p
    x = np.sign(c) * np.abs(c) ** e
    y = np.sign(s) * np.abs(s) ** e
    return centre + (rx * x)[:, None] * ax + (ry * y)[:, None] * ay


def loft(shape, centres, axs, ays, rxs, rys, seg, mat, tag=None, p=2.0, cap_start=True, cap_end=True):
    """Sweep an (super)ellipse along stations. A station with both radii 0 is a pole."""
    centres = np.asarray(centres, dtype=float)
    k = len(centres)
    axs = np.broadcast_to(np.asarray(axs, dtype=float), (k, 3))
    ays = np.broadcast_to(np.asarray(ays, dtype=float), (k, 3))
    verts, rings = [], []
    n = 0
    for i in range(k):
        if rxs[i] <= 0 and rys[i] <= 0:
            verts.append(centres[i][None, :])
            rings.append([n])
            n += 1
        else:
            ring = _ring(centres[i], axs[i], ays[i], rxs[i], rys[i], seg, p)
            verts.append(ring)
            rings.append(list(range(n, n + seg)))
            n += seg
    normal = np.cross(axs[0], ays[0])
    forward = float(normal @ (centres[-1] - centres[0]))
    flip = forward < 0
    faces = []
    for lo, hi in zip(rings[:-1], rings[1:]):
        for i in range(seg):
            j = (i + 1) % seg
            if len(lo) == 1 and len(hi) == 1:
                continue
            if len(lo) == 1:
                f = (lo[0], hi[j], hi[i])
            elif len(hi) == 1:
                f = (lo[i], lo[j], hi[0])
            else:
                f = (lo[i], lo[j], hi[j], hi[i])
            faces.append(f[::-1] if flip else f)
    if cap_start and len(rings[0]) > 1:
        f = tuple(rings[0][::-1])
        faces.append(f[::-1] if flip else f)
    if cap_end and len(rings[-1]) > 1:
        f = tuple(rings[-1])
        faces.append(f[::-1] if flip else f)
    shape.add(np.concatenate(verts), faces, mat, tag)


def capsule(shape, p0, p1, r0, r1, seg, rings, mat, tag=None, front=(0, -1, 0), flat=1.0,
            cap0=True, cap1=True, mid=2, p=2.0):
    """Tapered capsule from p0 to p1; radii r0, r1 (r*flat across the depth). Round caps unless open."""
    p0, p1 = np.asarray(p0, float), np.asarray(p1, float)
    a = unit(p1 - p0)
    ax, ay = basis_from(a, front)
    cs, rx, ry = [], [], []

    def station(centre, r):
        cs.append(centre)
        rx.append(r)
        ry.append(r * flat)

    nc = max(2, rings)
    if cap0:
        station(p0 - a * r0, 0.0)  # the pole
        for i in range(1, nc):
            phi = math.pi / 2 * (1 - i / nc)
            station(p0 - a * (r0 * math.sin(phi)), r0 * math.cos(phi))
    station(p0, r0)
    for i in range(1, mid):
        t = i / mid
        station(p0 + (p1 - p0) * t, r0 + (r1 - r0) * t)
    station(p1, r1)
    if cap1:
        for i in range(1, nc):
            phi = math.pi / 2 * (i / nc)
            station(p1 + a * (r1 * math.sin(phi)), r1 * math.cos(phi))
        station(p1 + a * r1, 0.0)
    loft(shape, cs, ax, ay, rx, ry, seg, mat, tag, p=p, cap_start=not cap0, cap_end=not cap1)


def ellipsoid(shape, centre, radii, seg, rings, mat, tag=None, axes=None, z_keep=None):
    """UV ellipsoid; `axes` is a 3x3 matrix whose rows are the local x, y, z directions."""
    axes = np.eye(3) if axes is None else np.asarray(axes, float)
    phis = [-math.pi / 2 + math.pi * i / rings for i in range(rings + 1)]
    cs, rx, ry = [], [], []
    for i, phi in enumerate(phis):
        cs.append(np.asarray(centre, float) + axes[2] * radii[2] * math.sin(phi))
        edge = i in (0, rings)
        rx.append(0.0 if edge else radii[0] * math.cos(phi))
        ry.append(0.0 if edge else radii[1] * math.cos(phi))
    loft(shape, cs, axes[0], axes[1], rx, ry, seg, mat, tag)


def stations_loft(shape, stations, seg, mat, tag=None, p=2.0, cap_start=True, cap_end=True,
                  front=(0, -1, 0)):
    """Loft through (position, r_front, r_side) stations; r_front runs along `front`."""
    pos = np.array([s[0] for s in stations], float)
    rx = [s[1] for s in stations]
    ry = [s[2] for s in stations]
    tangents = np.gradient(pos, axis=0) if len(pos) > 2 else np.tile(pos[-1] - pos[0], (len(pos), 1))
    axs, ays = [], []
    for t in tangents:
        ax, ay = basis_from(t, front)
        axs.append(ax)
        ays.append(ay)
    loft(shape, pos, axs, ays, rx, ry, seg, mat, tag, p=p, cap_start=cap_start, cap_end=cap_end)


def pillbox(shape, centre, size, seg, mat, tag=None, p=4.0, round_scale=(0.6, 0.88), axis_dir=(0, 0, 1),
            front=(0, -1, 0)):
    """A rounded block: half sizes (sx, sy, sz) along local x, y, axis_dir."""
    a = unit(axis_dir)
    ax, ay = basis_from(a, front)
    sx, sy, sz = size
    offs = [-sz, -sz * 0.97, sz * 0.97, sz]
    scales = [round_scale[0], round_scale[1], round_scale[1], round_scale[0]]
    centre = np.asarray(centre, float)
    cs = [centre + a * o for o in offs]
    loft(shape, cs, ax, ay, [sx * s for s in scales], [sy * s for s in scales], seg, mat, tag, p=p)


def disc(shape, centre, normal, radius, thickness, seg, mat, tag=None, front=(0, -1, 0), p=2.0):
    """A thin round patch standing on a surface (normal points away from the surface)."""
    n = unit(normal)
    ax, ay = basis_from(n, front if abs(unit(front) @ n) < 0.99 else (1, 0, 0))
    centre = np.asarray(centre, float)
    cs = [centre, centre + n * thickness]
    loft(shape, cs, ax, ay, [radius, radius * 0.96], [radius, radius * 0.96], seg, mat, tag, p=p)


def path_tube(shape, path, radius, seg, mat, tag=None, cap=True, flat=1.0, front=(0, -1, 0)):
    """A tube of constant radius along a polyline (rings follow the local tangent)."""
    pos = np.asarray(path, float)
    tangents = np.gradient(pos, axis=0)
    axs, ays = [], []
    prev = np.asarray(front, float)
    for t in tangents:
        ax, ay = basis_from(t, prev)
        prev = ax
        axs.append(ax)
        ays.append(ay)
    r = radius if hasattr(radius, '__len__') else [radius] * len(pos)
    loft(shape, pos, axs, ays, list(r), [x * flat for x in r], seg, mat, tag, cap_start=cap, cap_end=cap)


def to_blender(bpy, name, shape, material_list, smooth=True):
    """Build a Blender mesh object-data block from a Shape; materials are referenced by slot index."""
    mesh = bpy.data.meshes.new(name)
    pts = shape.points()
    mesh.from_pydata([tuple(v) for v in pts], [], [list(f) for f in shape.faces])
    mesh.update()
    index = {m.name: i for i, m in enumerate(material_list)}
    for m in material_list:
        mesh.materials.append(m)
    mesh.polygons.foreach_set('material_index', [index[n] for n in shape.mats])
    mesh.polygons.foreach_set('use_smooth', [smooth] * len(mesh.polygons))
    mesh.update()
    return mesh
