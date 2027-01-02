"""Shape gates for the cosmonaut look rules, as pure numpy functions on vertex arrays (metres, Z up, -Y front).

Each gate returns a measured number; `check_*` asserts it against the limit. `negative_controls()` feeds each
gate synthetic data that must fail, so a gate that passes everything is caught.
"""
import numpy as np

from .controls import must_fail

MIRROR_LIMIT = 0.0001  # brow meshes mirror each other within 0.1 mm
CROTCH_LIMIT = 0.005  # nothing between the thighs protrudes more than 5 mm beyond the thigh front plane
BROW_HAIR_CLEAR = 0.012  # the lowest hair point over the face is at least 12 mm above the brow tops
CROTCH_WINDOW = 0.05
CENTRE_HALF_WIDTH = 0.04
THIGH_X = (0.04, 0.13)


def mirror_error(left, right):
    """Largest distance from a mirrored left vertex (x -> -x) to the nearest right vertex, both ways."""
    left, right = np.asarray(left, float), np.asarray(right, float)
    flipped = left * np.array([-1.0, 1.0, 1.0])

    def one_way(a, b):
        d = np.linalg.norm(a[:, None, :] - b[None, :, :], axis=2)
        return float(d.min(axis=1).max())

    return max(one_way(flipped, right), one_way(right, flipped))


def crotch_extent(pts, crotch_z):
    """Forward (-Y) extent of the centre strip beyond the thigh front plane, in metres (0 when flush or behind)."""
    pts = np.asarray(pts, float)
    window = np.abs(pts[:, 2] - crotch_z) <= CROTCH_WINDOW
    ax = np.abs(pts[:, 0])
    thigh = pts[window & (ax >= THIGH_X[0]) & (ax <= THIGH_X[1])]
    centre = pts[window & (ax < CENTRE_HALF_WIDTH)]
    if not len(thigh) or not len(centre):
        raise ValueError('crotch gate found no thigh or centre vertices')
    return max(0.0, float(thigh[:, 1].min() - centre[:, 1].min()))


def brow_clearance(hair, brow_top_z):
    """Lowest hair vertex above the face (|x| < 115 mm, in front of y = -20 mm) minus the brow top height."""
    hair = np.asarray(hair, float)
    face = hair[(np.abs(hair[:, 0]) < 0.115) & (hair[:, 1] < -0.02)]
    if not len(face):
        raise ValueError('brow gate found no hair over the face')
    return float(face[:, 2].min() - brow_top_z)


def check_mirror(left, right):
    err = mirror_error(left, right)
    assert err <= MIRROR_LIMIT, f'brows are not mirror images: {err * 1000:.3f} mm'
    return err


def check_crotch(pts, crotch_z):
    ext = crotch_extent(pts, crotch_z)
    assert ext <= CROTCH_LIMIT, f'crotch protrudes {ext * 1000:.1f} mm beyond the thigh plane'
    return ext


def check_brow_clearance(hair, brow_top_z):
    gap = brow_clearance(hair, brow_top_z)
    assert gap >= BROW_HAIR_CLEAR, f'hair comes within {gap * 1000:.1f} mm of the brow tops'
    return gap


def negative_controls():
    """Each gate must reject data built to violate it (and accept the matching good data). The bad cases call the
    asserting check_* functions the build calls, so deleting one assertion fails its control."""
    rng = np.random.default_rng(3)
    brow = rng.random((40, 3)) * 0.05
    check_mirror(brow, brow * np.array([-1.0, 1.0, 1.0]))
    skewed = brow * np.array([-1.0, 1.0, 1.0]) + np.array([0.0, 0.0, 0.001])
    must_fail(check_mirror, brow, skewed)  # a 1 mm lift
    thin = brow * np.array([-1.0, 0.6, 1.0])
    must_fail(check_mirror, brow, thin)  # a thinner brow

    z = 0.35
    legs = np.array([[sx * 0.085, -0.072, z + dz] for sx in (1, -1) for dz in (-0.04, 0.0, 0.04)])
    flush = np.vstack([legs, [[0.0, -0.072, z], [0.02, -0.070, z + 0.03]]])
    assert check_crotch(flush, z) <= CROTCH_LIMIT
    pouch = np.vstack([legs, [[0.0, -0.090, z], [0.02, -0.085, z + 0.03]]])
    must_fail(check_crotch, pouch, z)  # an 18 mm pouch
    assert check_crotch(np.vstack([flush, [[0.0, -0.090, z + 0.2]]]), z) <= CROTCH_LIMIT, 'window ignored'
    for bad in (np.zeros((0, 3)), legs):
        try:
            crotch_extent(bad, z)
        except ValueError:
            continue
        raise AssertionError('crotch gate passes with no centre or no thigh vertices')

    hair = np.array([[0.0, -0.15, 1.13], [0.07, -0.16, 1.10], [0.2, -0.05, 1.0]])
    assert check_brow_clearance(hair, 1.056) >= BROW_HAIR_CLEAR
    low = np.vstack([hair, [[0.06, -0.16, 1.060]]])
    must_fail(check_brow_clearance, low, 1.056)  # a lock over the brow
