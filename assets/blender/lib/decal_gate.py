"""Decal visibility gate (pure numpy): the chest flag and mission patches are not buried under the pack straps.

An orthographic front z-buffer (the body gate's) draws the decal meshes (id 1) against every other opaque mesh (id 0);
the visible fraction is the decal's visible pixels over its pixels with nothing in front."""
import numpy as np

from . import body_gate as bg
from .controls import must_fail

PIXEL = 0.001
MIN_VISIBLE = 0.90


def visible_fraction(decal_tris, cover_tris, azimuth=0.0):
    if len(decal_tris) == 0:
        return 0.0
    empty = np.zeros((0, 3, 3))
    total = bg.visible_body_pixels(decal_tris, empty, azimuth, neck_z=10.0, pixel=PIXEL)
    if total == 0:
        return 0.0
    return min(1.0, bg.visible_body_pixels(decal_tris, cover_tris, azimuth, neck_z=10.0, pixel=PIXEL) / total)


def enforce(name, fraction):
    assert fraction >= MIN_VISIBLE, f'{name}: {fraction:.0%} visible from the front, under {MIN_VISIBLE:.0%}'


def negative_controls():
    """A decal with a bar over half of it fails; with the bar beside it, it passes."""
    decal = bg._quad(-0.02, 0.02, 0.0, 0.04, -0.10)
    over = bg._quad(-0.03, 0.0, -0.01, 0.05, -0.12)
    beside = bg._quad(0.03, 0.05, -0.01, 0.05, -0.12)
    enforce('control', visible_fraction(decal, beside))
    must_fail(enforce, 'control', visible_fraction(decal, over))
    must_fail(enforce, 'control', visible_fraction(np.zeros((0, 3, 3)), beside))  # no decal at all
