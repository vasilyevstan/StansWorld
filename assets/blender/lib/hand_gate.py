"""Hand turntable gate (pure numpy).

The hand is seen from 24 azimuths (every 15 degrees, full turn) by an orthographic camera at the finger mid-point
height. The silhouette width at that height is the extent of the mesh cross-section at the height along the
horizontal axis across the view direction. Both hands must stay wide from every side, so no camera angle sees a blade.
"""
import numpy as np

from .controls import must_fail

AZIMUTHS = [15.0 * i for i in range(24)]
MIN_WIDTH = 0.030
MIN_RATIO = 0.6
MIN_TIP = 0.008
LENGTH, LENGTH_TOL = 0.132, 0.010
GATED = ('lodH', 'lod0', 'lod1')
BAND_TIP = {'lod1': 0.006}  # the lod1 mitt has no finger caps; its tip is the rounded palm end
BAND_LENGTH = {'lod1': (0.128, 0.012)}  # the lod1 mitt is a merged hand of about the lod0 length


def section_points(points, faces, z0):
    """(n,2) xy points where the polygon edges of the mesh cross height z0 (a vertex on the plane counts once)."""
    out = []
    for face in faces:
        v = points[list(face)]
        for a in range(len(v)):
            p, q = v[a], v[(a + 1) % len(v)]
            if (p[2] > z0) != (q[2] > z0):
                t = (z0 - p[2]) / (q[2] - p[2])
                out.append(p[:2] + t * (q[:2] - p[:2]))
    return np.array(out)


def turntable(points, faces, z0):
    """Silhouette width at height z0 for each of the 24 azimuths (metres)."""
    sec = section_points(points, faces, z0)
    if not len(sec):
        return np.zeros(len(AZIMUTHS))
    a = np.radians(AZIMUTHS)
    axes = np.stack([np.cos(a), np.sin(a)], 1)
    proj = sec @ axes.T
    return proj.max(0) - proj.min(0)


def hand_metrics(points, faces, wrist, arm_dir):
    """Turntable widths at the finger mid-point and the fingertip, plus the hand length along the arm."""
    p = np.asarray(points, float)
    d = np.asarray(arm_dir, float) / np.linalg.norm(arm_dir)
    z_low = float(p[:, 2].min())
    z_mid = 0.5 * (z_low + float(wrist[2]))
    mid, tip = turntable(p, faces, z_mid), turntable(p, faces, z_low + 0.005)
    along = (p - wrist) @ d
    return {'mid': mid, 'tip': tip, 'length': float(along.max() - along.min())}


def check_hand(band, m):
    """Failure strings for one hand (empty = pass). Bands outside GATED are reported, not gated."""
    if band not in GATED:
        return []
    bad = []
    lo, hi = float(m['mid'].min()), float(m['mid'].max())
    if lo < MIN_WIDTH:
        bad.append(f'min width over 24 azimuths {lo * 1000:.1f} mm < {MIN_WIDTH * 1000:.0f}')
    if not hi > 0:
        bad.append('no silhouette at the finger mid-point (ratio undefined)')
    elif lo / hi < MIN_RATIO:
        bad.append(f'min/max {lo / hi:.2f} < {MIN_RATIO}')
    tip = BAND_TIP.get(band, MIN_TIP)
    if float(m['tip'].min()) < tip:
        bad.append(f'fingertip width {float(m["tip"].min()) * 1000:.1f} mm < {tip * 1000:.0f}')
    length, tol = BAND_LENGTH.get(band, (LENGTH, LENGTH_TOL))
    if abs(m['length'] - length) > tol:
        bad.append(f'length {m["length"] * 1000:.1f} mm outside {length * 1000:.0f} +-{tol * 1000:.0f}')
    return bad


def enforce_hand(band, side, m):
    """The assertion the build makes for one hand."""
    bad = check_hand(band, m)
    assert not bad, f'{band} {side} hand: ' + '; '.join(bad)


def summary(band, side, m):
    ratio = m['mid'].min() / m['mid'].max() if m['mid'].max() > 0 else 0.0
    return (f'{band} {side} mid_min={m["mid"].min() * 1000:.1f}mm mid_max={m["mid"].max() * 1000:.1f}mm '
            f'ratio={ratio:.2f} tip_min={m["tip"].min() * 1000:.1f}mm '
            f'length={m["length"] * 1000:.1f}mm')


def _synthetic(lo=0.045, hi=0.063, tip=0.02, length=0.132):
    mid = np.array([lo if i % 2 else hi for i in range(24)])
    return {'mid': mid, 'tip': np.full(24, tip), 'length': length}


def _box(w, d, h):
    """The four side walls (quads) of a w x d x h box with a ring of vertices at half height."""
    pts = np.array([(sx * w / 2, sy * d / 2, z) for z in (0.0, h / 2, h) for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1))], float)
    faces = [(lv * 4 + k, lv * 4 + (k + 1) % 4, (lv + 1) * 4 + (k + 1) % 4, (lv + 1) * 4 + k) for lv in (0, 1) for k in range(4)]
    return pts, faces


def negative_controls():
    """A good hand passes; each single defect (and plain blades) must be flagged by its own check, band by band.
    The bands are listed here, not read from GATED, so dropping a band from GATED fails a control."""
    steps = np.diff(AZIMUTHS + [AZIMUTHS[0] + 360.0])
    assert len(AZIMUTHS) == 24 and np.allclose(steps, 15.0), 'the turntable is not 24 azimuths every 15 degrees'
    bands = ('lodH', 'lod0')
    assert tuple(GATED[:2]) == bands, f'the hand gate no longer covers {bands}: {GATED}'
    cases = {'min width': _synthetic(lo=0.025, hi=0.04), 'min/max': _synthetic(lo=0.035, hi=0.075),
             'fingertip': _synthetic(tip=0.006), 'long': _synthetic(length=0.15), 'short': _synthetic(length=0.11)}
    plate = {'mid': np.array([0.06 if i % 12 == 0 else 0.012 for i in range(24)]), 'tip': np.full(24, 0.02), 'length': 0.132}
    stick = {'mid': np.full(24, 0.014), 'tip': np.full(24, 0.006), 'length': 0.132}
    nothing = {'mid': np.zeros(24), 'tip': np.zeros(24), 'length': 0.132}
    for band in bands:
        enforce_hand(band, 'good', _synthetic())
        for name, m in cases.items():
            message = must_fail(enforce_hand, band, name, m)
            keyword = 'length' if name in ('long', 'short') else name
            assert keyword in message, f'defect "{name}" not flagged at {band}: {message}'
        for name, m in (('plate', plate), ('stick', stick), ('no silhouette', nothing)):
            must_fail(enforce_hand, band, name, m)
    # A 46 x 132 mm slab hand whose vertices ring exactly at the mid-point height, in quads: it is a plate
    # (thin from one side), must be measured without dividing by zero, and must fail.
    pts, faces = _box(0.046, 0.012, 0.132)
    m = hand_metrics(pts, faces, np.array([0.0, 0.0, 0.132]), (0.0, 0.0, 1.0))
    assert 0.046 < m['mid'].max() < 0.0476 and m['mid'].min() > 0.011, 'quad faces or on-plane vertices are mis-measured'
    for band in bands:
        must_fail(enforce_hand, band, 'slab', m)
