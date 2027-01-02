"""Hair-lock gate (pure numpy): no lock of the lod0 main hair mesh hangs free of the head and the hair cap.

The locks are NOT taken from what the builder recorded. They are the connected pieces of the exported main hair mesh:
the largest piece is the cap, every other piece is a lock. The shell is the head skin plus the cap piece (the shell of the
tip gate, no other lock). A lock's stand-off is the distance of its farthest vertex to that shell, sampled on the surface
(a sample lies on the surface, so a distance is never under-reported). Every lock must stay within MAX_LOCK.
The number of judged locks is a constant (EXPECTED): removing all locks, or merging one into the cap piece, changes the
count and fails.

Why: at 1.5 m the lod0 lock rows at elevation -36 and -11 degrees (8-vertex bipyramids, 85 mm apart) stood 25..36 mm off
the head and read as dark shards in the white gap between the jaw, the nape and the dome (V6). lodH has the same rows as
smooth 26-vertex lenses 50 mm apart and reads as a chain; it is not judged (nor are lod1 and lod2, approved at their
distances; recorded as notes for M1e).

MAX_LOCK is the geometric mean of the fixed lod0 maximum and the 7fbb69c lod0 maximum (35.8 mm); both margins are at
least 19 %, printed as worst / limit - 1 on the fail side and limit / worst - 1 on the pass side."""
import numpy as np

from . import card_gate as cg
from .controls import must_fail

OLD_MAX = 0.0358  # the 7fbb69c lod0 maximum, metres
FIXED_MAX = 0.0188  # the fixed lod0 maximum (18.8 mm), metres
MAX_LOCK = (FIXED_MAX * OLD_MAX) ** 0.5  # 25.9 mm
EXPECTED = {'lod0': 26}
PINNED = EXPECTED['lod0']  # read by the controls, which must not follow a changed EXPECTED
MIN_MARGIN = 0.19


def pieces(points, faces):
    """(cap vertex set, list of lock vertex index arrays): the cap is the largest connected piece."""
    comps = cg.components(len(points), faces)
    cap = max(comps, key=len)
    return cap, [np.array(c) for c in comps if c is not cap]


def stand_offs(points, faces, skin_points, skin_faces):
    """Farthest-vertex distance to the head skin plus the cap for every lock piece of the mesh."""
    points = np.asarray(points, float)
    cap, locks = pieces(points, faces)
    cap_set = set(int(i) for i in cap)
    shell_p = np.vstack([skin_points, points])
    base = len(skin_points)
    shell_f = list(skin_faces) + [tuple(int(i) + base for i in f) for f in faces if int(f[0]) in cap_set]
    samples = cg.surface_samples(shell_p, shell_f)
    return [float(max(np.linalg.norm(samples - v, axis=1).min() for v in points[c])) for c in locks]


def check(band, offs, limit=None, expected=None):
    limit = MAX_LOCK if limit is None else limit
    expected = EXPECTED.get(band) if expected is None else expected
    if not offs:
        return [f'{band}: no hair lock was measured']
    fails = []
    if expected is not None and len(offs) != expected:
        fails.append(f'{band}: {len(offs)} hair locks were judged, expected {expected}')
    worst = max(offs)
    if worst > limit:
        over = sum(1 for d in offs if d > limit)
        fails.append(f'{band}: a hair lock stands {worst * 1000:.1f} mm from the head and the cap (limit {limit * 1000:.1f} mm; {over} of {len(offs)} over)')
    return fails


def enforce(band, offs, limit=None, expected=None):
    fails = check(band, offs, limit, expected)
    assert not fails, fails


def margins(worst_fixed):
    """(pass side limit / fixed - 1, fail side old / limit - 1) for the printed line."""
    return MAX_LOCK / worst_fixed - 1.0, OLD_MAX / MAX_LOCK - 1.0


def _skin():
    """A flat skin plate (two triangles) 0.4 m wide at z = 0."""
    p = np.array([(-0.2, -0.2, 0), (0.2, -0.2, 0), (0.2, 0.2, 0), (-0.2, 0.2, 0)], float)
    return p, [(0, 1, 2), (0, 2, 3)]


def _mesh(lock_heights, tips=None):
    """A cap triangle fan at z = 0.01 (a large piece) plus one small 3-vertex lock per height; `tips` lifts the third
    vertex of each lock to its own height."""
    pts = [(-0.05, -0.05, 0.01), (0.05, -0.05, 0.01), (0.05, 0.05, 0.01), (-0.05, 0.05, 0.01), (0.0, 0.0, 0.012)]
    faces = [(0, 1, 4), (1, 2, 4), (2, 3, 4), (3, 0, 4)]
    for k, h in enumerate(lock_heights):
        b = len(pts)
        x = -0.04 + 0.02 * k
        tip = h if tips is None else tips[k]
        pts += [(x, 0.0, h), (x + 0.004, 0.0, h), (x + 0.002, 0.003, tip)]
        faces.append((b, b + 1, b + 2))
    return np.array(pts, float), faces


def negative_controls():
    """Synthetic: a lock in range passes, a lock 30 mm up fails, no lock fails, a lock merged into the cap changes the count,
    the limit cannot be stretched to 200 mm, and the nearest vertex does not decide."""
    skin_p, skin_f = _skin()
    limit = 0.02
    pts, faces = _mesh([0.012, 0.015])
    offs = stand_offs(pts, faces, skin_p, skin_f)
    assert not check('lod0', offs, limit, 2), offs
    pts, faces = _mesh([0.012, 0.045])
    offs = stand_offs(pts, faces, skin_p, skin_f)
    must_fail(enforce, 'lod0', offs, limit, 2)
    must_fail(enforce, 'lod0', [], limit, 2)
    pts, faces = _mesh([0.012, 0.015])
    merged = faces + [(0, 5, 6)]  # a lock joined to the cap piece: it is no longer a piece of its own
    must_fail(enforce, 'lod0', stand_offs(pts, merged, skin_p, skin_f), limit, 2)
    must_fail(enforce, 'lod0', [0.03, 0.03], limit, 1)
    must_fail(enforce, 'lod0', [0.2], limit, 1)
    assert MAX_LOCK < 0.03, 'the lock limit was stretched'
    # the cap is part of the shell: a lock 15 mm above the cap (25 mm above the skin) is within a 20 mm limit
    pts, faces = _mesh([0.025])
    assert not check('lod0', stand_offs(pts, faces, skin_p, skin_f), limit, 1), 'the cap was left out of the shell'
    # the farthest vertex decides: one vertex at the cap, one 55 mm above it, fails
    pts, faces = _mesh([0.012], tips=[0.065])
    must_fail(enforce, 'lod0', stand_offs(pts, faces, skin_p, skin_f), limit, 1)
    # the judged count of the default is pinned: one lock fewer or more fails, the pinned count passes
    assert not check('lod0', [0.01] * PINNED)
    must_fail(enforce, 'lod0', [0.01] * (PINNED - 1))
    must_fail(enforce, 'lod0', [0.01] * (PINNED + 1))
