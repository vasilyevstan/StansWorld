"""Hair gate (pure numpy): the back and side locks must differ in length and width (no scales or pine cone).

The sizes are MEASURED on the built lock geometry, never read from what the builder requested: every connected piece of
the main hair mesh other than the cap (the largest piece) is a lock; its length is its largest extent and its width its
second extent along its own principal axes (thickness ignored)."""
import statistics

import numpy as np

from . import lock_gate
from .controls import must_fail

MIN_CV = 0.10


def cv(values):
    return statistics.pstdev(values) / statistics.mean(values)


def extents(points, faces):
    """(width, length) of every lock piece of a hair mesh, measured along the piece's principal axes."""
    points = np.asarray(points, float)
    _cap, locks = lock_gate.pieces(points, faces)
    out = []
    for c in locks:
        p = points[c] - points[c].mean(axis=0)
        proj = p @ np.linalg.svd(p, full_matrices=False)[2].T
        ext = np.sort(np.ptp(proj, axis=0))[::-1]
        out.append((float(ext[1]), float(ext[0])))
    return out


def check(sizes):
    """sizes: (width, length) per lock. Returns (width cv, length cv, failures)."""
    if len(sizes) < 2:
        return 0.0, 0.0, [f'{len(sizes)} locks measured, at least 2 needed']
    cw, cl = cv([s[0] for s in sizes]), cv([s[1] for s in sizes])
    fails = [f'{n} spread {c:.3f} < {MIN_CV}' for n, c in (('width', cw), ('length', cl)) if c < MIN_CV]
    return cw, cl, fails


def enforce(sizes):
    fails = check(sizes)[2]
    assert not fails, fails


def _lock_mesh(sizes):
    """A cap fan plus one flat 3-vertex lock per (width, length), so extents() can be run on a synthetic mesh."""
    pts = [(-0.1, 0, 0), (0.1, 0, 0), (0, 0.1, 0), (0, -0.1, 0), (0, 0, 0.01)]
    faces = [(0, 1, 4), (1, 2, 4), (2, 3, 4), (3, 0, 4)]
    for k, (w, l) in enumerate(sizes):
        b = len(pts)
        x = 0.3 + 0.1 * k
        pts += [(x, 0, 0), (x + w, 0, 0), (x, 0, l)]
        faces.append((b, b + 1, b + 2))
    return np.array(pts, float), faces


def negative_controls():
    """Uniform locks fail; so do locks that vary in only one of width and length; the sizes come from the geometry."""
    varied = [0.040, 0.046, 0.052, 0.058, 0.034] * 6
    same = [0.046] * 30
    must_fail(enforce, list(zip(same, same)))
    must_fail(enforce, list(zip(varied, same)))
    must_fail(enforce, list(zip(same, varied)))
    must_fail(enforce, [])
    mild = [0.044, 0.046, 0.048] * 10
    must_fail(enforce, list(zip(mild, mild)))
    enforce(list(zip(varied, varied)))
    # the same judgement on meshes: 30 identical locks fail, 30 varied locks pass, whatever was requested
    must_fail(enforce, extents(*_lock_mesh([(0.02, 0.05)] * 30)))
    measured = extents(*_lock_mesh(list(zip(varied, varied))))
    assert len(measured) == 30, measured
    enforce(measured)
