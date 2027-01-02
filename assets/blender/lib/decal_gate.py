"""Decal visibility gate (pure numpy): the chest flag and the mission patch are each clear of the pack straps.

Identity, not connectivity: the builder hands over two NAMED groups of decal faces, the flag (the two discs) and the
patch (the three bars). The number of primitives of each (connected parts of the group) is a constant of this file
(EXPECTED), never read back from the builder, so a missing, merged or relabelled primitive changes a count and fails.
Every face of the decal mesh must belong to exactly one named group. Connectivity is only the second check: each group
must be one piece (its front-view boxes touch). Each identity is then judged alone, pooled over its own primitives: an
orthographic front z-buffer (the body gate's) draws the group (id 1) against every other opaque mesh (id 0); the visible
fraction is its visible pixels over its pixels with nothing in front."""
import numpy as np

from . import body_gate as bg
from . import card_gate as cg
from .controls import must_fail

PIXEL = 0.001
MIN_VISIBLE = 0.90
EXPECTED = {'flag': 2, 'patch': 3}  # primitives of each identity: the two discs; the three bars
GAP = 0.002  # metres: boxes closer than this belong to one piece


def pieces(points, faces):
    """Triangles of each piece of a face group (connected parts whose x-z boxes are within GAP of each other are one piece)."""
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


def measure(points, faces, groups, cover_tris):
    """groups: identity -> list of primitives, each a list of faces. Per identity: primitives (non-empty lists), pieces (boxes merged) and the visible fraction from the front.
    Also the number of decal faces that belong to no named group (or to two) and the group names nobody expects."""
    named = [tuple(f) for g in groups.values() for prim in g for f in prim]
    out = {'unnamed': len([f for f in faces if tuple(f) not in set(named)]) + len(named) - len(set(named)),
           'unknown': sorted(set(groups) - set(EXPECTED))}
    for name in EXPECTED:
        prims = [[tuple(f) for f in prim] for prim in groups.get(name, []) if prim]
        g = [f for prim in prims for f in prim]
        if not g:
            out[name] = (0, 0, 0.0)
            continue
        out[name] = (len(prims), len(pieces(points, g)), visible_fraction(bg.fan(points, g), cover_tris))
    return out


def summary(m):
    return ' '.join(f'{n}=primitives {m[n][0]}/pieces {m[n][1]}/visible {m[n][2]:.3f}' for n in EXPECTED)


def check(name, m):
    fails = []
    for ident, expected in EXPECTED.items():
        prims, parts, visible = m[ident]
        if prims != expected:
            fails.append(f'{name}: the {ident} has {prims} primitives, expected {expected}')
        elif parts != 1:
            fails.append(f'{name}: the {ident} is {parts} separate pieces, expected one')
        if visible < MIN_VISIBLE:
            fails.append(f'{name}: the {ident} is {visible:.0%} visible from the front, under {MIN_VISIBLE:.0%}')
    if m['unnamed']:
        fails.append(f'{name}: {m["unnamed"]} decal faces belong to no named identity (or to two)')
    if m['unknown']:
        fails.append(f'{name}: unexpected decal identities {m["unknown"]}')
    return fails


def enforce(name, m):
    fails = check(name, m)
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
    """Flag (two overlapping discs) and patch (three stacked bars) with nothing in front pass. A strap over one identity
    (individually 0 %), a bar over half of one, a missing, extra, merged or relabelled primitive, badge and middle stripe
    removed together (two stripes are two pieces but not the patch), an unnamed face and an unknown identity all fail."""
    rects = [(-0.06, -0.02, 0.0, 0.04), (-0.05, -0.03, 0.01, 0.03),
             (0.02, 0.05, 0.0, 0.006), (0.02, 0.05, 0.007, 0.013), (0.02, 0.05, 0.014, 0.02)]
    pts, faces = _quad_mesh(rects)
    flag, patch = [[f] for f in faces[:2]], [[f] for f in faces[2:]]  # one list of faces per primitive
    beside = bg._quad(0.08, 0.09, -0.01, 0.05, -0.12)

    def run(groups, cover=beside, fs=faces):
        return measure(pts, fs, groups, cover)

    good = {'flag': flag, 'patch': patch}
    enforce('control', run(good))
    strap = bg._quad(0.015, 0.06, -0.01, 0.03, -0.12)  # hides the patch completely, misses the flag
    hidden = run(good, strap)
    assert hidden['patch'][2] == 0.0 and hidden['flag'][2] == 1.0, hidden
    must_fail(enforce, 'control', hidden)
    pooled = visible_fraction(bg.fan(pts, faces), strap)
    assert pooled > 0.5, pooled  # pooled over both identities the strap would pass
    must_fail(enforce, 'control', run(good, bg._quad(-0.07, -0.04, -0.01, 0.05, -0.12)))  # half of the flag hidden
    must_fail(enforce, 'control', run({'patch': patch}))  # the flag omitted
    must_fail(enforce, 'control', run({'flag': flag}))  # the patch omitted
    must_fail(enforce, 'control', run({'flag': flag[:1], 'patch': patch}))  # one disc missing
    must_fail(enforce, 'control', run({'flag': flag[:1], 'patch': patch}, fs=faces[:1] + faces[2:]))  # ... and its faces removed too
    must_fail(enforce, 'control', run({'flag': flag, 'patch': patch[:2]}, fs=faces[:4]))  # a stripe removed with its faces
    must_fail(enforce, 'control', run({'flag': flag, 'patch': patch[:2]}))  # one stripe missing
    must_fail(enforce, 'control', run({'patch': patch[:2]}, fs=faces[2:4]))  # badge and middle stripe removed: two stripes remain
    must_fail(enforce, 'control', run({'patch': patch[:1] + patch[2:]}, fs=faces[2:3] + faces[4:]))  # badge and one stripe removed
    must_fail(enforce, 'control', run({'flag': flag, 'patch': patch[:1] + patch[2:]}))  # middle stripe removed
    must_fail(enforce, 'control', run({'flag': flag + patch[:1], 'patch': patch[1:]}))  # a stripe relabelled into the flag
    must_fail(enforce, 'control', run({'flag': flag, 'patch': patch + [[faces[0]]]}))  # a face listed twice
    must_fail(enforce, 'control', run({'flag': flag, 'patch': patch[:2]}, fs=faces))  # a face without an identity
    must_fail(enforce, 'control', run({**good, 'badge': []}))  # an unexpected identity
    wrap = lambda fs: [[f] for f in fs]
    many = _quad_mesh(rects + [(0.06, 0.08, 0.0, 0.02)])
    must_fail(enforce, 'control', measure(many[0], many[1], {'flag': wrap(many[1][:2]), 'patch': wrap(many[1][2:])}, beside))  # a sixth primitive
    apart = _quad_mesh(rects[:4] + [(0.05, 0.06, 0.02, 0.03)])  # the third stripe moved away: two pieces
    must_fail(enforce, 'control', measure(apart[0], apart[1], {'flag': wrap(apart[1][:2]), 'patch': wrap(apart[1][2:])}, beside))
    touching, tf = _quad_mesh([(0.0, 0.01, 0.0, 0.01), (0.0115, 0.02, 0.0, 0.01)])
    assert len(pieces(touching, tf)) == 1, 'decal parts whose boxes touch must be one piece'
    must_fail(enforce, 'control', {'flag': (0, 0, 0.0), 'patch': (0, 0, 0.0), 'unnamed': 0, 'unknown': []})
