"""Hand shape gate (pure numpy): length, thickness, and the front-silhouette width of one hand.

All points are the vertices of one hand (palm and fingers). The front view looks along +y, so the silhouette width
at a height is the x extent of the mesh cross-section at that height. The finger mid-point is halfway between the
wrist joint height and the lowest point of the hand; the fingertip slab sits 4 to 7 mm above the lowest point.
"""
import numpy as np

MIN_MID_WIDTH = {'lodH': 0.014, 'lod0': 0.014, 'lod1': 0.012, 'lod2': 0.012}
MIN_TIP_WIDTH = {'lodH': 0.008, 'lod0': 0.008}
MIN_LENGTH_RATIO = 1.2  # versus the round-2 hand of the same band
MIN_THICKNESS_RATIO = 1.25


def section_width(points, tris, z0):
    """x extent of the mesh cross-section at height z0 (the width of the front silhouette there)."""
    xs = []
    for tri in tris:
        v = points[list(tri)]
        for a, b in ((0, 1), (1, 2), (2, 0)):
            za, zb = v[a][2], v[b][2]
            if (za - z0) * (zb - z0) < 0:
                t = (z0 - za) / (zb - za)
                xs.append(v[a][0] + t * (v[b][0] - v[a][0]))
            elif za == z0:
                xs.append(v[a][0])
    return float(max(xs) - min(xs)) if xs else 0.0


def hand_metrics(points, tris, wrist, arm_dir):
    """length along the arm axis, thickness across the palm, and the front widths at mid-finger and fingertip."""
    p = np.asarray(points, float)
    d = np.asarray(arm_dir, float) / np.linalg.norm(arm_dir)
    e_x = np.cross([0.0, 1.0, 0.0], d)
    e_x /= np.linalg.norm(e_x)
    along, across = (p - wrist) @ d, (p - wrist) @ e_x
    z_low = float(p[:, 2].min())
    z_mid = 0.5 * (z_low + float(wrist[2]))
    return {'length': float(along.max() - along.min()), 'thickness': float(across.max() - across.min()),
            'mid_width': section_width(p, tris, z_mid), 'tip_width': section_width(p, tris, z_low + 0.005)}


def check_hand(band, m, round2):
    """Failures (strings) for one band's hand metrics against the limits; round2 has 'length' and 'thickness'."""
    bad = []
    if m['mid_width'] < MIN_MID_WIDTH[band]:
        bad.append(f'mid-finger front width {m["mid_width"] * 1000:.1f} mm < {MIN_MID_WIDTH[band] * 1000:.0f}')
    if band in MIN_TIP_WIDTH and m['tip_width'] < MIN_TIP_WIDTH[band]:
        bad.append(f'fingertip width {m["tip_width"] * 1000:.1f} mm < {MIN_TIP_WIDTH[band] * 1000:.0f}')
    if m['length'] < MIN_LENGTH_RATIO * round2['length']:
        bad.append(f'length {m["length"] * 1000:.1f} mm < {MIN_LENGTH_RATIO} x round 2')
    if m['thickness'] < MIN_THICKNESS_RATIO * round2['thickness']:
        bad.append(f'thickness {m["thickness"] * 1000:.1f} mm < {MIN_THICKNESS_RATIO} x round 2')
    return bad


# Recorded measurements (metres) of the round-2 hands (the reference) and the round-3 hands (the controls).
ROUND2 = {'lodH': {'length': 0.1092, 'thickness': 0.0322}, 'lod0': {'length': 0.1087, 'thickness': 0.0307},
          'lod1': {'length': 0.0440, 'thickness': 0.0234}, 'lod2': {'length': 0.0440, 'thickness': 0.0270}}
ROUND3 = {'lodH': {'length': 0.1269, 'thickness': 0.0386, 'mid_width': 0.0209, 'tip_width': 0.0140},
          'lod0': {'length': 0.1263, 'thickness': 0.0367, 'mid_width': 0.0181, 'tip_width': 0.0135}}


def negative_controls():
    """The round-3 hands (too short, too thin) must fail at lodH and lod0; a hand with no width must fail everywhere."""
    for band, m in ROUND3.items():
        assert check_hand(band, m, ROUND2[band]), f'round-3 hand passes the hand gate at {band}'
    for band in ROUND2:
        blade = {'length': 0.2, 'thickness': 0.06, 'mid_width': 0.006, 'tip_width': 0.003}
        assert check_hand(band, blade, ROUND2[band]), f'a blade passes the hand gate at {band}'
