"""Hand turntable gate (pure numpy).

The hand is seen from 24 azimuths (every 15 degrees, full turn) by an orthographic camera at the finger mid-point
height. The silhouette width at that height is the extent of the mesh cross-section at the height along the
horizontal axis across the view direction. Both hands must stay wide from every side, so no camera angle sees a blade.
"""
import numpy as np

AZIMUTHS = [15.0 * i for i in range(24)]
MIN_WIDTH = 0.030
MIN_RATIO = 0.6
MIN_TIP = 0.008
LENGTH, LENGTH_TOL = 0.132, 0.010
GATED = ('lodH', 'lod0')


def section_points(points, tris, z0):
    """(n,2) xy points of the mesh cross-section at height z0."""
    out = []
    for tri in tris:
        v = points[list(tri)]
        for a, b in ((0, 1), (1, 2), (2, 0)):
            za, zb = v[a][2], v[b][2]
            if (za - z0) * (zb - z0) < 0:
                t = (z0 - za) / (zb - za)
                out.append(v[a][:2] + t * (v[b][:2] - v[a][:2]))
    return np.array(out)


def turntable(points, tris, z0):
    """Silhouette width at height z0 for each of the 24 azimuths (metres)."""
    sec = section_points(points, tris, z0)
    if not len(sec):
        return np.zeros(len(AZIMUTHS))
    a = np.radians(AZIMUTHS)
    axes = np.stack([np.cos(a), np.sin(a)], 1)
    proj = sec @ axes.T
    return proj.max(0) - proj.min(0)


def hand_metrics(points, tris, wrist, arm_dir):
    """Turntable widths at the finger mid-point and the fingertip, plus the hand length along the arm."""
    p = np.asarray(points, float)
    d = np.asarray(arm_dir, float) / np.linalg.norm(arm_dir)
    z_low = float(p[:, 2].min())
    z_mid = 0.5 * (z_low + float(wrist[2]))
    mid, tip = turntable(p, tris, z_mid), turntable(p, tris, z_low + 0.005)
    along = (p - wrist) @ d
    return {'mid': mid, 'tip': tip, 'length': float(along.max() - along.min())}


def check_hand(band, m):
    """Failure strings for one hand (empty = pass). lod1 and lod2 are reported, not gated."""
    if band not in GATED:
        return []
    bad = []
    lo, hi = float(m['mid'].min()), float(m['mid'].max())
    if lo < MIN_WIDTH:
        bad.append(f'min width over 24 azimuths {lo * 1000:.1f} mm < {MIN_WIDTH * 1000:.0f}')
    if lo / hi < MIN_RATIO:
        bad.append(f'min/max {lo / hi:.2f} < {MIN_RATIO}')
    if float(m['tip'].min()) < MIN_TIP:
        bad.append(f'fingertip width {float(m["tip"].min()) * 1000:.1f} mm < {MIN_TIP * 1000:.0f}')
    if abs(m['length'] - LENGTH) > LENGTH_TOL:
        bad.append(f'length {m["length"] * 1000:.1f} mm outside {LENGTH * 1000:.0f} +-{LENGTH_TOL * 1000:.0f}')
    return bad


def summary(band, side, m):
    return (f'{band} {side} mid_min={m["mid"].min() * 1000:.1f}mm mid_max={m["mid"].max() * 1000:.1f}mm '
            f'ratio={m["mid"].min() / m["mid"].max():.2f} tip_min={m["tip"].min() * 1000:.1f}mm '
            f'length={m["length"] * 1000:.1f}mm')


def _synthetic(lo=0.045, hi=0.063, tip=0.02, length=0.132):
    mid = np.array([lo if i % 2 else hi for i in range(24)])
    return {'mid': mid, 'tip': np.full(24, tip), 'length': length}


def negative_controls():
    """A good hand passes; each single defect (and plain blades) must be flagged by its own check."""
    steps = np.diff(AZIMUTHS + [AZIMUTHS[0] + 360.0])
    assert len(AZIMUTHS) == 24 and np.allclose(steps, 15.0), 'the turntable is not 24 azimuths every 15 degrees'
    assert not check_hand('lodH', _synthetic()), 'the good synthetic hand fails the hand gate'
    cases = {'min width': _synthetic(lo=0.025, hi=0.04), 'min/max': _synthetic(lo=0.035, hi=0.075),
             'fingertip': _synthetic(tip=0.006), 'long': _synthetic(length=0.15), 'short': _synthetic(length=0.11)}
    for band in GATED:
        for name, m in cases.items():
            bad = check_hand(band, m)
            keyword = 'length' if name in ('long', 'short') else name
            assert any(keyword in b for b in bad), f'defect "{name}" not flagged at {band}: {bad}'
        plate = {'mid': np.array([0.06 if i % 12 == 0 else 0.012 for i in range(24)]), 'tip': np.full(24, 0.02), 'length': 0.132}
        stick = {'mid': np.full(24, 0.014), 'tip': np.full(24, 0.006), 'length': 0.132}
        for name, m in (('plate', plate), ('stick', stick)):
            assert check_hand(band, m), f'a {name} passes the hand gate at {band}'
