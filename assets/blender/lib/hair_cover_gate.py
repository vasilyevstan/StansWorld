"""Hair coverage gate (pure numpy): no head skin shows through the hair seen from behind.

The coarse bands build the hair cap from a few facets; a facet chord cuts inside the skull and skin shows through it.
An orthographic z-buffer (the body gate's) draws the head skin (id 1) and every other opaque mesh (id 0) from the back
and the back three-quarters, and counts head-skin pixels above the nape. The limit is zero."""
import numpy as np

from . import body_gate as bg
from .controls import must_fail

AZIMUTHS = (180.0, 140.0, 220.0)  # the back and +-40 degrees
MAX_PIXELS = 0
# The region: head-skin faces behind the ear plane (centroid y > 0.07 m; the ears sit at y -0.03..0.04 and the hairline
# rises over them by design) and above the nape line (z >= head centre - 0.07 m). Ears, temples and the face are outside.
BACK_Y = 0.07


def skin_pixels(head_tris, cover_tris, z_min):
    """Worst count over the back views of visible head-skin pixels at or above z_min."""
    worst = 0
    for az in AZIMUTHS:
        bg.LAST = []
        try:
            bg.visible_body_pixels(head_tris, cover_tris, az, neck_z=10.0)
            worst = max(worst, sum(1 for _, z in bg.LAST if z >= z_min))
        finally:
            bg.LAST = None
    return worst


def enforce(band, count):
    assert count <= MAX_PIXELS, f'{band}: {count} head-skin pixels show through the hair seen from behind'


def _sphere(r, n=24, m=12, z0=0.0):
    pts = [(r * np.cos(a) * np.sin(p), r * np.sin(a) * np.sin(p), z0 + r * np.cos(p))
           for p in np.linspace(0.05, np.pi - 0.05, m) for a in np.linspace(0, 2 * np.pi, n, endpoint=False)]
    pts = np.array(pts)
    tris = []
    for j in range(m - 1):
        for i in range(n):
            a, b = j * n + i, j * n + (i + 1) % n
            c, d = (j + 1) * n + i, (j + 1) * n + (i + 1) % n
            tris += [(pts[a], pts[b], pts[c]), (pts[b], pts[d], pts[c])]
    return np.array(tris)


def negative_controls():
    """A full shell over the head hides it; a shell with a chord cut into the skull (a facet inside the head) does not."""
    head = _sphere(0.18, 32, 16, 1.0)
    shell = _sphere(0.20, 32, 16, 1.0)
    assert skin_pixels(head, shell, 0.9) == 0, 'a full shell leaves skin visible'
    sunk = shell.copy()
    idx = np.nonzero((sunk[:, :, 1].mean(axis=1) > 0.12) & (np.abs(sunk[:, :, 0].mean(axis=1)) < 0.06))[0]
    sunk[idx, :, :2] *= 0.5  # facets pulled well inside the head, at the back
    sunk[idx, :, 2] = 1.0 + (sunk[idx, :, 2] - 1.0) * 0.5
    must_fail(enforce, 'control', skin_pixels(head, sunk, 0.9))
