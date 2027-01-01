"""Procedural mesh primitives for the character builders (numpy in, plain vertex/face lists out).

Every primitive appends to a `Shape` and returns nothing; a `Shape` keeps, per face, a material
name and a tag (for the body: its region), and can be turned into a Blender mesh. Winding is
produced outward by construction, so closed pieces never need a normal recalculation.
"""

import math
import sys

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


def _call_site():
    """The line of the builder call that made a primitive: a band-independent name for its UV island."""
    frame = sys._getframe(2)
    while frame is not None and not frame.f_code.co_filename.endswith('cosmonaut.py'):
        frame = frame.f_back
    return frame.f_lineno if frame is not None else 0


class Shape:
    """Faces with a material, a tag, per-corner UVs in a unit square and the island each belongs to."""

    def __init__(self, name=''):
        self.name = name
        self.verts = []  # list of (n, 3) arrays
        self.vtags = []  # one tag per vertex (drives the skin rule)
        self.count = 0
        self.faces = []
        self.mats = []
        self.tags = []
        self.uvs = []  # per face: one (u, v) per corner, in the unit square of its island
        self.labels = []  # per face: the island label
        self.roots = []  # (i, j): the two vertex indices of each hair card's root edge
        self.islands = {}  # label -> {'mat', 'w', 'h'} in metres
        self._seen = {}
        self._centres = {}

    def _mirror_label(self, line, centre):
        """A piece that mirrors an earlier piece of the same builder line (x -> -x) reuses its UV island."""
        if abs(centre[0]) < 0.002:
            return None
        for label, c in self._centres.get(line, []):
            if abs(c[0] + centre[0]) < 0.002 and abs(c[1] - centre[1]) < 0.002 and abs(c[2] - centre[2]) < 0.002:
                return label
        return None

    def add(self, verts, faces, mat, tag=None, uvs=None, label=None, size=None):
        verts = np.asarray(verts, dtype=float)
        if label is None:
            line = _call_site()
            centre = verts.mean(axis=0)
            label = self._mirror_label(line, centre)
            if label is None:
                n = self._seen.get(line, 0)
                self._seen[line] = n + 1
                label = f'{line}.{n}'
                self._centres.setdefault(line, []).append((label, centre))
        self.verts.append(verts)
        self.vtags.extend([tag] * len(verts))
        self.faces.extend([tuple(int(i) + self.count for i in f) for f in faces])
        self.mats.extend([mat] * len(faces))
        self.tags.extend([tag] * len(faces))
        self.uvs.extend(uvs if uvs is not None else [[(0.5, 0.5)] * len(f) for f in faces])
        self.labels.extend([label] * len(faces))
        if size is not None:
            self.islands.setdefault(label, {'mat': mat, 'w': size[0], 'h': size[1]})
        self.count += len(verts)
        return label

    def merge(self, other):
        base = self.count
        self.verts.append(other.points())
        self.vtags.extend(other.vtags)
        self.faces.extend([tuple(i + base for i in f) for f in other.faces])
        self.mats.extend(other.mats)
        self.tags.extend(other.tags)
        self.uvs.extend(other.uvs)
        self.labels.extend(other.labels)
        self.roots.extend((i + base, j + base) for i, j in other.roots)
        for label, isl in other.islands.items():
            self.islands.setdefault(label, isl)
        for line, n in other._seen.items():
            self._seen[line] = max(self._seen.get(line, 0), n)
        for line, items in other._centres.items():
            self._centres.setdefault(line, []).extend(items)
        self.count += other.count

    def keep_faces(self, keep):
        """Drop every face whose flag is False (vertices stay; unused ones are harmless)."""
        idx = [i for i, k in enumerate(keep) if k]
        self.faces = [self.faces[i] for i in idx]
        self.mats = [self.mats[i] for i in idx]
        self.tags = [self.tags[i] for i in idx]
        self.uvs = [self.uvs[i] for i in idx]
        self.labels = [self.labels[i] for i in idx]
        used = set(self.labels)
        self.islands = {k: v for k, v in self.islands.items() if k in used}

    def face_area(self, i):
        a = self.points()[list(self.faces[i])]
        return 0.5 * float(np.linalg.norm(sum(np.cross(a[k], a[(k + 1) % len(a)]) for k in range(len(a)))))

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


def polygon_area(points, faces):
    total = 0.0
    for f in faces:
        a = points[list(f)]
        total += 0.5 * float(np.linalg.norm(np.cross(a[1:-1] - a[0], a[2:] - a[0]).sum(axis=0)))
    return total


def loft(shape, centres, axs, ays, rxs, rys, seg, mat, tag=None, p=2.0, cap_start=True, cap_end=True,
         share=None):
    """Sweep an (super)ellipse along stations. A station with both radii 0 is a pole.

    Every ring gets u = its angle fraction, v = the meridian arc length fraction, so one primitive
    is one rectangular UV island; `share` = (label, (w, h)) makes several primitives use one island.
    """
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
    allv = np.concatenate(verts)
    first = np.array([allv[r[0]] for r in rings])
    arc = np.concatenate([[0.0], np.cumsum(np.linalg.norm(np.diff(first, axis=0), axis=1))])
    height = max(float(arc[-1]), 1e-6)
    vv = arc / height
    faces, uvs = [], []

    def put(f, uv):
        if flip:
            f, uv = f[::-1], uv[::-1]
        faces.append(tuple(f))
        uvs.append(list(uv))

    for k, (lo, hi) in enumerate(zip(rings[:-1], rings[1:])):
        v0, v1 = float(vv[k]), float(vv[k + 1])
        for i in range(seg):
            j = (i + 1) % seg
            u0, u1 = i / seg, (i + 1) / seg
            if len(lo) == 1 and len(hi) == 1:
                continue
            if len(lo) == 1:
                put((lo[0], hi[j], hi[i]), [((u0 + u1) / 2, v0), (u1, v1), (u0, v1)])
            elif len(hi) == 1:
                put((lo[i], lo[j], hi[0]), [(u0, v0), (u1, v0), ((u0 + u1) / 2, v1)])
            else:
                put((lo[i], lo[j], hi[j], hi[i]), [(u0, v0), (u1, v0), (u1, v1), (u0, v1)])
    n_side = len(faces)
    caps = []
    for ring, present, at_end in ((rings[0], cap_start, False), (rings[-1], cap_end, True)):
        if present and len(ring) > 1:
            t = np.arange(len(ring)) * (2 * math.pi / len(ring))
            uv = [(0.5 + 0.36 * math.cos(a), 0.5 + 0.36 * math.sin(a)) for a in t]
            put(tuple(ring) if at_end else tuple(ring[::-1]), uv if at_end else uv[::-1])
            caps.append(len(faces) - 1)
    area = polygon_area(allv, faces[:n_side])
    if share is not None:
        label = share[0]
        shape.add(allv, faces[:n_side], mat, tag, uvs=uvs[:n_side], label=label, size=share[1])
    else:
        label = shape.add(allv, faces[:n_side], mat, tag, uvs=uvs[:n_side], size=(area / height, height))
    for k, fi in enumerate(caps):  # each cap is its own island, the disc of the unit square holds its polygon
        pts = allv[list(faces[fi])]
        side = math.sqrt(polygon_area(pts, [tuple(range(len(pts)))]) / (math.pi * 0.36 ** 2))
        shape.add(pts, [tuple(range(len(pts)))], mat, tag, uvs=[uvs[fi]], label=f'{label}c{k}', size=(side, side))


def capsule(shape, p0, p1, r0, r1, seg, rings, mat, tag=None, front=(0, -1, 0), flat=1.0,
            cap0=True, cap1=True, mid=2, p=2.0, share=None):
    """Tapered capsule from p0 to p1; radii r0, r1 (r*flat across the depth). Round caps unless open."""
    p0, p1 = np.asarray(p0, float), np.asarray(p1, float)
    a = unit(p1 - p0)
    ax, ay = basis_from(a, front)
    cs, rx, ry = [], [], []

    def station(centre, r):
        cs.append(centre)
        rx.append(r)
        ry.append(r * flat)

    nc = max(1, rings)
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
    loft(shape, cs, ax, ay, rx, ry, seg, mat, tag, p=p, cap_start=not cap0, cap_end=not cap1, share=share)


def ellipsoid(shape, centre, radii, seg, rings, mat, tag=None, axes=None, phi=(-90.0, 90.0), share=None):
    """UV ellipsoid; `axes` rows are the local x, y, z. `phi` (degrees) trims it to a band (open ends)."""
    axes = np.eye(3) if axes is None else np.asarray(axes, float)
    lo, hi = math.radians(phi[0]), math.radians(phi[1])
    rings = max(2, rings)
    phis = [lo + (hi - lo) * i / rings for i in range(rings + 1)]
    cs, rx, ry = [], [], []
    for i, ph in enumerate(phis):
        cs.append(np.asarray(centre, float) + axes[2] * radii[2] * math.sin(ph))
        pole = abs(abs(ph) - math.pi / 2) < 1e-9
        rx.append(0.0 if pole else radii[0] * math.cos(ph))
        ry.append(0.0 if pole else radii[1] * math.cos(ph))
    loft(shape, cs, axes[0], axes[1], rx, ry, seg, mat, tag, cap_start=False, cap_end=False, share=share)


def stations_loft(shape, stations, seg, mat, tag=None, p=2.0, cap_start=True, cap_end=True,
                  front=(0, -1, 0), share=None):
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
    loft(shape, pos, axs, ays, rx, ry, seg, mat, tag, p=p, cap_start=cap_start, cap_end=cap_end, share=share)


def pillbox(shape, centre, size, seg, mat, tag=None, p=4.0, round_scale=(0.6, 0.88), axis_dir=(0, 0, 1),
            front=(0, -1, 0), share=None):
    """A rounded block: half sizes (sx, sy, sz) along local x, y, axis_dir."""
    a = unit(axis_dir)
    ax, ay = basis_from(a, front)
    sx, sy, sz = size
    offs = [-sz, -sz * 0.97, sz * 0.97, sz]
    scales = [round_scale[0], round_scale[1], round_scale[1], round_scale[0]]
    centre = np.asarray(centre, float)
    cs = [centre + a * o for o in offs]
    loft(shape, cs, ax, ay, [sx * s for s in scales], [sy * s for s in scales], seg, mat, tag, p=p, share=share)


def disc(shape, centre, normal, radius, thickness, seg, mat, tag=None, front=(0, -1, 0), p=2.0, share=None):
    """A thin round patch standing on a surface (normal points away from the surface)."""
    n = unit(normal)
    ax, ay = basis_from(n, front if abs(unit(front) @ n) < 0.99 else (1, 0, 0))
    centre = np.asarray(centre, float)
    cs = [centre, centre + n * thickness]
    loft(shape, cs, ax, ay, [radius, radius * 0.96], [radius, radius * 0.96], seg, mat, tag, p=p, share=share)


def path_tube(shape, path, radius, seg, mat, tag=None, cap=True, flat=1.0, front=(0, -1, 0), share=None):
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
    loft(shape, pos, axs, ays, list(r), [x * flat for x in r], seg, mat, tag, cap_start=cap, cap_end=cap,
         share=share)


def card(shape, p0, p1, width, bend, seg_v, mat, tag, share, front=(0, -1, 0)):
    """A tapered double-sided hair strip from p0 (root) to p1 (tip), bowed by `bend` along its width."""
    p0, p1 = np.asarray(p0, float), np.asarray(p1, float)
    a = unit(p1 - p0)
    ax, _ay = basis_from(a, front)
    side = np.cross(a, ax)
    rows, uvs, faces = [], [], []
    for k in range(seg_v + 1):
        t = k / seg_v
        w = width * 0.5 * (1.0 - 0.85 * t)
        c = p0 + (p1 - p0) * t + ax * bend * math.sin(math.pi * t * 0.5)
        rows.append((c - side * w, c + side * w))
    verts = np.array([r for pair in rows for r in pair])
    shape.roots.append((shape.count, shape.count + 1))  # the t = 0 edge
    for k in range(seg_v):
        i0, i1 = 2 * k, 2 * k + 1
        j0, j1 = 2 * k + 2, 2 * k + 3
        t0, t1 = k / seg_v, (k + 1) / seg_v
        faces.append((i0, i1, j1, j0))
        uvs.append([(0.0, t0), (1.0, t0), (1.0, t1), (0.0, t1)])
        faces.append((i1, i0, j0, j1))
        uvs.append([(1.0, t0), (0.0, t0), (0.0, t1), (1.0, t1)])
    shape.add(verts, faces, mat, tag, uvs=uvs, label=share[0], size=share[1])


def to_blender(bpy, name, shape, material_list, slots, corner_uvs, smooth=True):
    """Build a Blender mesh from a Shape: `slots` is the material slot index per face, `corner_uvs` one
    (u, v) per face corner in atlas space. Several slots may hold the same material (one glTF primitive each)."""
    mesh = bpy.data.meshes.new(name)
    pts = shape.points()
    mesh.from_pydata([tuple(v) for v in pts], [], [list(f) for f in shape.faces])
    mesh.update()
    for m in material_list:
        mesh.materials.append(m)
    mesh.polygons.foreach_set('material_index', list(slots))
    mesh.polygons.foreach_set('use_smooth', [smooth] * len(mesh.polygons))
    layer = mesh.uv_layers.new(name='UVMap')
    flat = [c for face in corner_uvs for uv in face for c in uv]
    layer.data.foreach_set('uv', flat)
    mesh.update()
    return mesh
