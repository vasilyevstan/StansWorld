"""Hair coverage gate (pure numpy): no head skin shows through the hair seen from behind.

The coarse bands build the hair cap from a few facets; a facet chord cuts inside the skull and skin shows through it.
An orthographic z-buffer draws every opaque triangle of the band: the whole head skin (id 1, the occluder too), the rest
of the body and every other opaque mesh (id 0). Each pixel remembers the world position of the surface that won it. A
pixel counts when its winner is head skin whose world position lies in the region (y > BACK_Y and z >= z_min), so the
region is clipped at the planes, not chosen by face. The views are the back and the back three-quarters; the limit is
zero. A view whose region is (nearly) empty in the bare head fails: nothing measured must not pass."""
import math

import numpy as np

from .controls import must_fail

AZIMUTHS = (180.0, 140.0, 220.0)  # the back and +-40 degrees
MAX_PIXELS = 0
PIXEL = 0.002  # metres
# The region: head skin behind the ear plane (y > 0.07 m; the ears sit at y -0.03..0.04 and the hairline rises over them
# by design) and above the nape line (z >= head centre - 0.07 m). Ears, temples and the face are outside.
BACK_Y = 0.07
# Coverage: region pixels of the bare head (no hair, no other mesh) from each view. The floor is 80 % of the smallest
# count measured over the four bands and three views (11,666 px at lod2 from 140 degrees; docs/CHARACTERS.md).
MIN_REGION_PIXELS = 9300
CUTOFF = 0.5  # the hair page material is alpha-tested (MASK, alphaCutoff 0.5)


def opaque(page, samples):
    """Whether a face is drawn opaque by the runtime. `page` is the face's material page; `samples` are the painted
    alpha values (0..255) of the hair page at the face's corners and centroid (None for the other pages).
    An atlas face is opaque; a glass face never is; a hair-page (alpha-tested) face counts only when every sample
    reaches the cutoff, so it hides what is behind it only where the strands are; anything else fails closed."""
    if page == 'atlas':
        return True
    if page == 'hair':
        return bool(samples) and min(samples) / 255.0 >= CUTOFF
    return False


def opaque_faces(pages, samples):
    return [opaque(p, s) for p, s in zip(pages, samples)]


def render(skin_tris, cover_tris, azimuth_deg, pixel=PIXEL):
    """(skin-visible mask, world y, world z) of the nearest surface; camera at -y turned by the azimuth."""
    a = math.radians(azimuth_deg)
    rot = np.array([[math.cos(a), -math.sin(a), 0.0], [math.sin(a), math.cos(a), 0.0], [0.0, 0.0, 1.0]])
    groups = [(np.asarray(t, float).reshape(-1, 3, 3), i) for t, i in ((cover_tris, 0), (skin_tris, 1))]
    groups = [(t, i) for t, i in groups if len(t)]
    allv = np.vstack([(t @ rot.T).reshape(-1, 3) for t, _ in groups])
    x0, z0 = allv[:, 0].min() - pixel, allv[:, 2].min() - pixel
    w, h = int((allv[:, 0].max() + pixel - x0) / pixel) + 1, int((allv[:, 2].max() + pixel - z0) / pixel) + 1
    depth = np.full((h, w), np.inf)
    owner = np.zeros((h, w), np.int8)
    wy = np.zeros((h, w))
    wz = np.zeros((h, w))
    for world, ident in groups:
        for t, tw in zip(world @ rot.T, world):
            su, sv, d = (t[:, 0] - x0) / pixel, (t[:, 2] - z0) / pixel, t[:, 1]
            u0, u1 = max(int(math.floor(su.min())), 0), min(int(math.ceil(su.max())), w - 1)
            v0, v1 = max(int(math.floor(sv.min())), 0), min(int(math.ceil(sv.max())), h - 1)
            if u0 > u1 or v0 > v1:
                continue
            den = (sv[1] - sv[2]) * (su[0] - su[2]) + (su[2] - su[1]) * (sv[0] - sv[2])
            if abs(den) < 1e-12:
                continue
            uu, vv = np.meshgrid(np.arange(u0, u1 + 1) + 0.5, np.arange(v0, v1 + 1) + 0.5)
            l0 = ((sv[1] - sv[2]) * (uu - su[2]) + (su[2] - su[1]) * (vv - sv[2])) / den
            l1 = ((sv[2] - sv[0]) * (uu - su[2]) + (su[0] - su[2]) * (vv - sv[2])) / den
            l2 = 1.0 - l0 - l1
            inside = (l0 >= -1e-9) & (l1 >= -1e-9) & (l2 >= -1e-9)
            z = l0 * d[0] + l1 * d[1] + l2 * d[2]
            cur = depth[v0:v1 + 1, u0:u1 + 1]
            win = inside & (z < cur - 1e-6)
            cur[win] = z[win]
            owner[v0:v1 + 1, u0:u1 + 1][win] = ident
            wy[v0:v1 + 1, u0:u1 + 1][win] = (l0 * tw[0, 1] + l1 * tw[1, 1] + l2 * tw[2, 1])[win]
            wz[v0:v1 + 1, u0:u1 + 1][win] = (l0 * tw[0, 2] + l1 * tw[1, 2] + l2 * tw[2, 2])[win]
    return (owner == 1) & (depth < np.inf), wy, wz


def region_pixels(skin_tris, cover_tris, z_min, azimuth):
    """Visible head-skin pixels inside the region (world y > BACK_Y, z >= z_min) from one view."""
    if len(skin_tris) == 0:
        return 0
    vis, wy, wz = render(skin_tris, cover_tris, azimuth)
    return int((vis & (wy > BACK_Y) & (wz >= z_min)).sum())


def measure(skin_tris, cover_tris, z_min):
    """(visible region pixels per view, region pixels per view with nothing in front)."""
    empty = np.zeros((0, 3, 3))
    return ([region_pixels(skin_tris, cover_tris, z_min, az) for az in AZIMUTHS],
            [region_pixels(skin_tris, empty, z_min, az) for az in AZIMUTHS])


def check(band, visible, bare):
    fails = []
    for az, v, b in zip(AZIMUTHS, visible, bare):
        if b < MIN_REGION_PIXELS:
            fails.append(f'{band}: the region is empty from {az:.0f} degrees ({b} px), nothing was measured')
        if v > MAX_PIXELS:
            fails.append(f'{band}: {v} head-skin pixels show through the hair from {az:.0f} degrees')
    return fails


def enforce(band, visible, bare):
    fails = check(band, visible, bare)
    assert not fails, fails


def _sphere(r, n=24, m=12, z0=0.0, keep=None):
    pts = [(r * np.cos(a) * np.sin(p), r * np.sin(a) * np.sin(p), z0 + r * np.cos(p))
           for p in np.linspace(0.05, np.pi - 0.05, m) for a in np.linspace(0, 2 * np.pi, n, endpoint=False)]
    pts = np.array(pts)
    tris = []
    for j in range(m - 1):
        for i in range(n):
            a, b = j * n + i, j * n + (i + 1) % n
            c, d = (j + 1) * n + i, (j + 1) * n + (i + 1) % n
            for t in ((pts[a], pts[b], pts[c]), (pts[b], pts[d], pts[c])):
                if keep is None or keep(np.mean(t, axis=0)):
                    tris.append(t)
    return np.array(tris).reshape(-1, 3, 3)


def negative_controls():
    """Fixture head (r 0.18 at z 1.0) under shells of r 0.20: a full shell passes; a hole inside the region fails; a hole
    just outside it (below the nape plane, or in front of the ear plane) passes; a head with no region fails."""
    z_min = 0.93
    head = _sphere(0.18, 32, 16, 1.0)
    full = _sphere(0.20, 32, 16, 1.0)

    def run(shell, skin=head):
        return check('control', *measure(skin, shell, z_min))

    assert run(full) == [], 'a full shell leaves skin visible or the region empty'
    in_region = _sphere(0.20, 32, 16, 1.0, keep=lambda c: not (c[1] > 0.10 and abs(c[0]) < 0.08 and c[2] > 1.0))
    assert run(in_region), 'a hole inside the region is missed'
    below_nape = _sphere(0.20, 32, 16, 1.0, keep=lambda c: not (c[2] < 0.90 and c[1] > 0.0))
    assert run(below_nape) == [], 'a hole below the nape plane counts'
    in_front = _sphere(0.20, 32, 16, 1.0, keep=lambda c: not (c[1] < 0.0 and c[2] > 1.0))
    assert run(in_front) == [], 'a hole in front of the ear plane counts'
    front_only = _sphere(0.18, 32, 16, 1.0, keep=lambda c: c[1] < 0.0)
    must_fail(enforce, 'control', *measure(front_only, full, z_min))  # nothing of the head lies in the region
    must_fail(enforce, 'control', *measure(np.zeros((0, 3, 3)), full, z_min))
    for sign in (1, -1):  # a lateral hole that only an oblique view sees
        side = _sphere(0.20, 32, 16, 1.0, keep=lambda c: not (sign * c[0] > 0.165 and c[1] > 0.0 and 1.0 < c[2] < 1.1))
        visible, bare = measure(head, side, z_min)
        assert check('control', visible, bare) and visible[0] == 0, 'an oblique-only hole is missed or seen from the back'
    small = _sphere(0.20, 32, 16, 1.0, keep=lambda c: not (c[1] > 0.10 and abs(c[0]) < 0.03 and 1.0 < c[2] < 1.04))
    assert run(small), 'a small hole (about 600 px) is tolerated'
    # what counts as an occluder: page and alpha decide, never the geometry
    n = len(full)
    for page, samples, expect in (('atlas', None, True), ('glass', None, False), ('hair', [255] * 5, True), ('hair', [0] * 5, False),
                                  ('hair', [255, 255, 255, 255, 0], False), ('hair', [127] * 5, False), ('hair', [128] * 5, True),
                                  ('hair', None, False), ('other', None, False)):
        assert opaque(page, samples) is expect, (page, samples, expect)
    for page, samples in (('hair', [0] * 5), ('glass', None)):  # a full shell of cutout or glass faces hides nothing
        keep = opaque_faces([page] * n, [samples] * n)
        assert run(full[np.array(keep, bool)]), f'a full shell of {page} faces with samples {samples} hides the skin'
    assert run(full[np.array(opaque_faces(['hair'] * n, [[255] * 5] * n), bool)]) == [], 'an opaque-texel shell does not cover'
