"""Decal visibility gate (pure numpy): the chest flag and the mission patch are each clear of the pack straps.

The decal mesh is split into pieces: connected parts, merged when their front-view boxes touch (the flag's two discs, the
patch's three bars). The expected number of pieces is present (a missing decal fails) and every piece is judged alone: an
orthographic front z-buffer (the body gate's) draws the piece (id 1) against every other opaque mesh (id 0); the visible
fraction is its visible pixels over its pixels with nothing in front. Pooling the pieces would let one hide the other."""
import numpy as np

from . import body_gate as bg
from . import card_gate as cg
from .controls import must_fail

PIXEL = 0.001
MIN_VISIBLE = 0.90
EXPECTED_PIECES = 2  # the flag and the mission patch
GAP = 0.002  # metres: boxes closer than this belong to one decal


def pieces(points, faces):
    """Triangles of each decal piece (connected parts whose x-z boxes are within GAP of each other are one piece)."""
    boxes = []
    for comp in cg.components(len(points), faces):
        p = points[comp][:, [0, 2]]
        boxes.append([set(comp), p.min(axis=0) - GAP / 2, p.max(axis=0) + GAP / 2])
    merged = True
    while merged:
        merged = False
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                a, b = boxes[i], boxes[j]
                if np.all(a[1] <= b[2]) and np.all(b[1] <= a[2]):
                    boxes[i] = [a[0] | b[0], np.minimum(a[1], b[1]), np.maximum(a[2], b[2])]
                    del boxes[j]
                    merged = True
                    break
            if merged:
                break
    return [bg.fan(points, [f for f in faces if f[0] in box[0]]) for box in boxes]


def visible_fraction(decal_tris, cover_tris, azimuth=0.0):
    if len(decal_tris) == 0:
        return 0.0
    empty = np.zeros((0, 3, 3))
    total = bg.visible_body_pixels(decal_tris, empty, azimuth, neck_z=10.0, pixel=PIXEL)
    if total == 0:
        return 0.0
    return min(1.0, bg.visible_body_pixels(decal_tris, cover_tris, azimuth, neck_z=10.0, pixel=PIXEL) / total)


def fractions(points, faces, cover_tris):
    return [visible_fraction(t, cover_tris) for t in pieces(points, faces)]


def check(name, values):
    fails = []
    if len(values) != EXPECTED_PIECES:
        fails.append(f'{name}: {len(values)} decals found, expected {EXPECTED_PIECES}')
    fails += [f'{name}: decal {i} is {v:.0%} visible from the front, under {MIN_VISIBLE:.0%}' for i, v in enumerate(values) if v < MIN_VISIBLE]
    return fails


def enforce(name, values):
    fails = check(name, values)
    assert not fails, fails


def _quad_mesh(rects, y=0.0):
    """Points and faces of flat quads (x0, x1, z0, z1)."""
    pts, faces = [], []
    for x0, x1, z0, z1 in rects:
        k = len(pts)
        pts += [(x0, y, z0), (x1, y, z0), (x1, y, z1), (x0, y, z1)]
        faces.append((k, k + 1, k + 2, k + 3))
    return np.array(pts, float), faces


def negative_controls():
    """Two decals with nothing in front pass. A strap over one decal (individually 100 % / 0 %, mostly visible if pooled),
    a bar over half of a decal, a missing decal and an unexpected third piece all fail."""
    pts, faces = _quad_mesh([(-0.06, -0.02, 0.0, 0.04), (0.02, 0.05, 0.0, 0.02)])
    beside = bg._quad(0.08, 0.09, -0.01, 0.05, -0.12)
    enforce('control', fractions(pts, faces, beside))
    strap = bg._quad(0.015, 0.06, -0.01, 0.03, -0.12)  # hides the small decal completely, misses the large one
    lone = fractions(pts, faces, strap)
    assert min(lone) == 0.0 and max(lone) == 1.0, lone
    must_fail(enforce, 'control', lone)
    pooled = visible_fraction(bg.fan(pts, faces), strap)
    assert pooled > 0.5, pooled
    half = bg._quad(-0.07, -0.04, -0.01, 0.05, -0.12)
    must_fail(enforce, 'control', fractions(pts, faces, half))
    one_pts, one_faces = _quad_mesh([(-0.06, -0.02, 0.0, 0.04)])
    must_fail(enforce, 'control', fractions(one_pts, one_faces, beside))  # the smaller decal omitted
    must_fail(enforce, 'control', [])
    many = _quad_mesh([(-0.06, -0.02, 0.0, 0.04), (0.02, 0.05, 0.0, 0.02), (0.06, 0.08, 0.0, 0.02)])
    must_fail(enforce, 'control', fractions(*many, beside))
    touching, tf = _quad_mesh([(0.0, 0.01, 0.0, 0.01), (0.0115, 0.02, 0.0, 0.01)])
    assert len(pieces(touching, tf)) == 1, 'decal parts whose boxes touch must be one piece'
