"""Boot gate (pure numpy): the sole is a flat block, not a cone or a flipper.

The boot mesh is cut by a horizontal plane just above the ground; the cut's extent along the foot (y) and across it (x)
is the contact footprint. A cone-tipped or flat-flipper boot has a footprint much shorter and narrower than its
overall length and width; a blunt block keeps most of both."""
import numpy as np

from .controls import must_fail

CUT_Z = 0.012  # metres above the ground
MIN_LENGTH_FRACTION = 0.80  # of the boot's overall length
MIN_WIDTH = 0.095  # metres: width of one boot's footprint (the real boot is about 0.13 m wide)


def cut_points(points, faces, z0):
    """Points where polygon edges cross the plane z = z0."""
    out = []
    for f in faces:
        for a, b in zip(f, list(f[1:]) + [f[0]]):
            p, q = points[a], points[b]
            if (p[2] > z0) != (q[2] > z0):
                t = (z0 - p[2]) / (q[2] - p[2])
                out.append(p + t * (q - p))
    return np.array(out).reshape(-1, 3)


def footprint(points, faces, side=1):
    """(length along y, width along x, overall length along y) of one boot (the one with x of the given sign)."""
    pts = points[points[:, 0] * side > 0]
    keep = [f for f in faces if all(points[i][0] * side > 0 for i in f)]
    cut = cut_points(points, keep, CUT_Z)
    if len(cut) < 3:
        return 0.0, 0.0, float(np.ptp(pts[:, 1]))
    return float(np.ptp(cut[:, 1])), float(np.ptp(cut[:, 0])), float(np.ptp(pts[:, 1]))


def check(band, fp):
    length, width, overall = fp
    fails = []
    if overall <= 0 or length < MIN_LENGTH_FRACTION * overall:
        fails.append(f'{band} boot footprint {length * 1000:.0f} mm is under {MIN_LENGTH_FRACTION:.0%} of the boot length {overall * 1000:.0f} mm')
    if width < MIN_WIDTH:
        fails.append(f'{band} boot footprint is {width * 1000:.0f} mm wide, under {MIN_WIDTH * 1000:.0f} mm')
    return fails


def enforce(band, fp):
    fails = check(band, fp)
    assert not fails, fails


def _block(l, w, h, tip):
    """Closed loft-like solid: w x h cross-section over length l whose ends shrink to `tip` of the width."""
    ys = [0.0, 0.05 * l, 0.95 * l, l]
    ws = [tip * w, w, w, tip * w]
    pts = []
    for y, ww in zip(ys, ws):
        for sx, sz in ((-1, 0.0), (1, 0.0), (1, 1.0), (-1, 1.0)):
            pts.append((0.1 + 0.5 * ww * (sx + 1), y, sz * h))
    faces = [(k * 4 + i, k * 4 + (i + 1) % 4, (k + 1) * 4 + (i + 1) % 4, (k + 1) * 4 + i) for k in range(3) for i in range(4)]
    return np.array(pts, float), faces


def negative_controls():
    """A block passes; a cone-tipped boot (ends shrink to a point over half the length) and a narrow flipper fail."""
    block = _block(0.3, 0.13, 0.1, 1.0)
    enforce('control', footprint(*block))
    cone = []
    for k in range(9):
        t = k / 8.0
        w = 0.13 * max(0.02, 1 - abs(2 * t - 1) ** 2)
        rise = 0.05 * (2 * t - 1) ** 2  # the sole curves up toward both ends, like a cone or a flipper
        for sx, sz in ((-1, 0.0), (1, 0.0), (1, 1.0), (-1, 1.0)):
            cone.append((0.1 + 0.5 * w * (sx + 1), 0.3 * t, rise + sz * 0.05))
    faces = [(k * 4 + i, k * 4 + (i + 1) % 4, (k + 1) * 4 + (i + 1) % 4, (k + 1) * 4 + i) for k in range(8) for i in range(4)]
    must_fail(enforce, 'control', footprint(np.array(cone, float), faces))
    must_fail(enforce, 'control', footprint(*_block(0.3, 0.05, 0.1, 1.0)))
