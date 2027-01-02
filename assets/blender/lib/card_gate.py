"""Strand-card gates (pure numpy): the root edge of every hair card lies on the hair shell (the scalp cap and its locks),
and no card rooted below the ear line ends in free air.

A card's root is NOT read from what the builder recorded. It is derived from the exported per-face UVs: the card is a
strip whose two end rows are the vertices with the lowest and the highest island v, and the end whose painted root
channel (the hair page's tint mask, blue) is higher is the root end. The recorded `Shape.roots` pair must equal it
(a second check, so a wrong record fails), and a UV flip moves the root to the other end and fails the distances.
The root distance is the largest distance of the two root vertices to the shell surface, sampled on a barycentric grid
(at most SPACING apart where a triangle edge is at most MAX_K * SPACING = 40 mm, coarser beyond; a sample lies on the
surface, so a distance is never under-reported). A card whose tip touches the shell but whose root floats fails.
The tip gate: for every card (flyaways are free by design) rooted at or below LOWER_ROOT_Z_MAX, the farthest tip-end
vertex must lie within MAX_TIP of the head skin and the hair shell (cap and locks, no other card). The number of such
cards per band is a constant (EXPECTED_LOWER), so a card re-rooted above the cut cannot drop out of the judgement.
MAX_TIP = 22.0 mm is the geometric mean of the lodH-as-shipped maximum (18.4 mm) and the d2872cb lod0 maximum (26.3 mm),
ratio 1.43; the margins are 19.6 % (lodH, 22.0 / 18.4 = 1.196) and 19.5 % (lod0, 26.3 / 22.0 = 1.195), not 25 %: no N
separates the two with 25 % on each side. It measures tip stand-off from the head, not how the cards read."""
import numpy as np

from .controls import must_fail

MAX_ROOT = 0.004  # metres
SPACING = 0.001  # metres between shell samples
MAX_K = 40  # subdivisions per triangle edge
MAX_TIP = 0.022  # metres
# the lowest rung of cards: everything at or below the ear line (nothing roots there in this asset; the lowest roots are z 1.126..1.15)
LOWER_ROOT_Z_MAX = 1.155  # the 1.15 of ruling R14 leaves the third lod0 card (z 1.1503) outside by 0.3 mm
EXPECTED_LOWER = {'lodH': 15, 'lod0': 3}


def sample_page(page, uvs, channel):
    """The page values (uint8) of one channel at each (u, v) (v up, nearest texel) and at their centroid."""
    size_h, size_w = page.shape[0], page.shape[1]
    pts = [tuple(uv) for uv in uvs]
    pts.append(tuple(np.mean(np.array(pts, float), axis=0)))
    return [int(page[min(size_h - 1, max(0, int((1.0 - v) * size_h))), min(size_w - 1, max(0, int(u * size_w))), channel])
            for u, v in pts]


def ends(faces, uvs, channel=None):
    """(root pair, tip pair) of every card (connected piece), sorted vertex indices, from the per-face island UVs.
    With `channel` (the painted root channel at every face corner) the end with the higher channel is the root;
    without it the lowest-v end is (the convention the builder writes, used while the page does not exist yet)."""
    vv, ch = {}, {}
    for k, f in enumerate(faces):
        for c, vi in enumerate(f):
            vv[vi] = float(uvs[k][c][1])
            if channel is not None:
                ch.setdefault(vi, float(channel[k][c]))
    n = max(max(f) for f in faces) + 1 if faces else 0
    out = []
    for comp in components(n, faces):
        lo, hi = min(vv[i] for i in comp), max(vv[i] for i in comp)
        low = tuple(sorted(i for i in comp if abs(vv[i] - lo) < 1e-6))
        high = tuple(sorted(i for i in comp if abs(vv[i] - hi) < 1e-6))
        assert len(low) == 2 and len(high) == 2, f'a card has {len(low)} / {len(high)} vertices on its end rows'
        if channel is None:
            out.append((low, high))
            continue
        a, b = np.mean([ch[i] for i in low]), np.mean([ch[i] for i in high])
        assert a != b, 'the painted page does not say which end of a card is the root'
        out.append((low, high) if a > b else (high, low))
    return out


def check_record(derived, recorded):
    """The recorded root pairs equal the UV-derived ones (as sets of sorted pairs)."""
    a = sorted(tuple(sorted(r)) for r, _t in derived)
    b = sorted(tuple(sorted(p)) for p in recorded)
    return [] if a == b else [f'the recorded card roots differ from the UV-derived roots ({len(a)} derived, {len(b)} recorded, '
                              f'{len(set(a) ^ set(b))} pairs differ)']


def enforce_record(band, derived, recorded):
    fails = [f'{band}: {m}' for m in check_record(derived, recorded)]
    assert not fails, fails


def components(n, faces):
    parent = list(range(n))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for f in faces:
        for v in f[1:]:
            parent[find(v)] = find(f[0])
    groups = {}
    for f in faces:
        groups.setdefault(find(f[0]), set()).update(f)
    return [sorted(g) for g in groups.values()]


def surface_samples(points, faces, spacing=0.002, max_k=MAX_K):
    out = []
    for f in faces:
        for m in range(1, len(f) - 1):
            a, b, c = points[f[0]], points[f[m]], points[f[m + 1]]
            edge = max(np.linalg.norm(b - a), np.linalg.norm(c - a), np.linalg.norm(c - b))
            k = int(min(max_k, max(1, np.ceil(edge / spacing))))
            out.extend(a + (i / k) * (b - a) + (j / k) * (c - a) for i in range(k + 1) for j in range(k + 1 - i))
    return np.array(out, float).reshape(-1, 3)


def root_distances(card_points, roots, shell_points, shell_faces):
    """Largest root-vertex distance to the shell for each card; `roots` is one (i, j) vertex pair per card."""
    samples = surface_samples(shell_points, shell_faces, SPACING)
    out = []
    for pair in roots:
        p = card_points[list(pair)]
        out.append(float(max(np.linalg.norm(samples - v, axis=1).min() for v in p)))
    return out


def tip_distances(points, cards, surface_points, surface_faces, z_max):
    """Farthest tip-end vertex distance to the surface for every card whose root lies at or below z_max;
    `cards` is one (root pair, tip pair) per card."""
    samples = surface_samples(surface_points, surface_faces, SPACING)
    out = []
    for root, tip in cards:
        if float(points[list(root)][:, 2].mean()) > z_max:
            continue
        out.append(float(max(np.linalg.norm(samples - v, axis=1).min() for v in points[list(tip)])))
    return out


def check_tips(band, distances, limit=None, expected=None):
    limit = MAX_TIP if limit is None else limit
    expected = EXPECTED_LOWER.get(band) if expected is None else expected
    if not distances:
        return [f'{band}: no hair card rooted at or below z {LOWER_ROOT_Z_MAX} was measured']
    if expected is not None and len(distances) != expected:
        return [f'{band}: {len(distances)} hair cards are rooted at or below z {LOWER_ROOT_Z_MAX}, expected {expected}']
    worst = max(distances)
    if worst > limit:
        over = sum(1 for d in distances if d > limit)
        return [f'{band}: a hair card tip stands {worst * 1000:.1f} mm from the head and the hair shell (limit {limit * 1000:.0f} mm; {over} of {len(distances)} over)']
    return []


def enforce_tips(band, distances, limit=None, expected=None):
    fails = check_tips(band, distances, limit, expected)
    assert not fails, fails


def check(band, distances, expected=None):
    fails = []
    if not distances:
        fails.append(f'{band}: no hair card roots were measured')
    if expected is not None and len(distances) != expected:
        fails.append(f'{band}: {len(distances)} card roots measured for {expected} cards')
    worst = max(distances) if distances else 0.0
    if worst > MAX_ROOT:
        over = sum(1 for d in distances if d > MAX_ROOT)
        fails.append(f'{band}: a hair card root floats {worst * 1000:.1f} mm from the hair shell (limit {MAX_ROOT * 1000:.0f} mm; {over} over)')
    return fails


def enforce(band, distances, expected=None):
    fails = check(band, distances, expected)
    assert not fails, fails


def negative_controls():
    """A card rooted on the shell passes, with its tip free or touching; a card whose root floats 15 mm fails even when its
    tip touches the shell; one floating card among rooted ones decides; nothing measured fails."""
    shell_p = np.array([(0, 0, 0), (0.1, 0, 0), (0, 0.1, 0)], float)
    shell_f = [(0, 1, 2)]
    roots = [(0, 1)]
    free_tip = np.array([(0.02, 0.02, 0.0), (0.03, 0.02, 0.0), (0.02, 0.02, 0.05), (0.03, 0.02, 0.05)], float)
    enforce('control', root_distances(free_tip, roots, shell_p, shell_f), 1)
    floating = np.array([(0.02, 0.02, 0.015), (0.03, 0.02, 0.015), (0.02, 0.02, 0.0), (0.03, 0.02, 0.0)], float)  # tip on the shell
    measured = root_distances(floating, roots, shell_p, shell_f)
    assert measured[0] > 0.014, measured
    must_fail(enforce, 'control', measured, 1)
    one_end = np.array([(0.02, 0.02, 0.0), (0.03, 0.02, 0.012), (0.02, 0.02, 0.05), (0.03, 0.02, 0.05)], float)
    must_fail(enforce, 'control', root_distances(one_end, roots, shell_p, shell_f), 1)  # one root vertex lifted
    must_fail(enforce, 'control', [0.05], 1)
    must_fail(enforce, 'control', [0.0, 0.0, 0.015], 3)  # one floating card among rooted ones decides
    enforce('control', [0.0, 0.003], 2)
    must_fail(enforce, 'control', [], 1)
    must_fail(enforce, 'control', [0.0], 2)  # a card whose root was not measured
    uv_controls()
    tip_controls()


def _strip(flip=False):
    """Two-row-per-step card strip (3 rows) with UVs: v = 0 at the root row, or at the tip row when flipped."""
    faces = [(0, 1, 3, 2), (2, 3, 5, 4)]
    vs = [0.0, 0.5, 1.0]
    if flip:
        vs = vs[::-1]
    uvs = [[(0.0, vs[0]), (1.0, vs[0]), (1.0, vs[1]), (0.0, vs[1])], [(0.0, vs[1]), (1.0, vs[1]), (1.0, vs[2]), (0.0, vs[2])]]
    return faces, uvs


def _page():
    """A 16 x 16 fixture of the painted hair page: the blue root channel is 255 in the lower half (v < 0.5)."""
    page = np.zeros((16, 16, 4), np.uint8)
    page[8:, :, 2] = 255
    return page


def uv_controls():
    """Roots come from the UVs and the page: the convention end is the root; a flipped UV moves the root to the tip
    row (the page says so); a recorded pair that differs fails; an ambiguous page fails."""
    faces, uvs = _strip()
    page = _page()
    chan = [[sample_page(page, [(u, v)], 2)[0] for u, v in uv] for uv in uvs]
    (root, tip), = ends(faces, uvs, chan)
    assert root == (0, 1) and tip == (4, 5), (root, tip)
    assert ends(faces, uvs) == [((0, 1), (4, 5))]
    enforce_record('control', [(root, tip)], [(0, 1)])
    must_fail(enforce_record, 'control', [(root, tip)], [(4, 5)])  # the tip pair recorded as the root
    must_fail(enforce_record, 'control', [(root, tip)], [])
    must_fail(enforce_record, 'control', [(root, tip)], [(0, 1), (2, 3)])
    fflip, uflip = _strip(flip=True)
    chan = [[sample_page(page, [(u, v)], 2)[0] for u, v in uv] for uv in uflip]
    (root2, _tip2), = ends(fflip, uflip, chan)
    assert root2 == (4, 5), root2  # the flipped UVs make the page call the far row the root
    must_fail(enforce_record, 'control', [(root2, _tip2)], [(0, 1)])  # and the recorded pair no longer matches
    shell_p = np.array([(0, 0, 0), (0.2, 0, 0), (0, 0.2, 0)], float)
    pts = np.array([(0.02, 0.02, 0.0), (0.03, 0.02, 0.0), (0.02, 0.02, 0.025), (0.03, 0.02, 0.025),
                    (0.02, 0.02, 0.05), (0.03, 0.02, 0.05)], float)
    enforce('control', root_distances(pts, [root], shell_p, [(0, 1, 2)]), 1)
    must_fail(enforce, 'control', root_distances(pts, [root2], shell_p, [(0, 1, 2)]), 1)  # the flip measures the free row
    flat = np.zeros((16, 16, 4), np.uint8)
    must_fail(lambda: ends(faces, uvs, [[sample_page(flat, [(u, v)], 2)[0] for u, v in uv] for uv in uvs]))


def tip_controls():
    """A tip on the head or the shell passes; a tip standing free beyond the limit fails, and one such card among
    attached ones decides; a card rooted above the ear line is not judged; nothing below the ear line fails."""
    surf_p = np.array([(0, 0, 0), (0.3, 0, 0), (0, 0.3, 0)], float)
    surf_f = [(0, 1, 2)]

    def card_at(tip_z, root_z=0.0):
        return np.array([(0.02, 0.02, root_z), (0.03, 0.02, root_z), (0.02, 0.02, tip_z), (0.03, 0.02, tip_z)], float)

    cards = [((0, 1), (2, 3))]
    on = tip_distances(card_at(0.0), cards, surf_p, surf_f, 0.1)
    enforce_tips('control', on)
    near = tip_distances(card_at(MAX_TIP * 0.8), cards, surf_p, surf_f, 0.1)
    enforce_tips('control', near)
    free = tip_distances(card_at(MAX_TIP * 1.3), cards, surf_p, surf_f, 0.1)
    must_fail(enforce_tips, 'control', free)
    must_fail(enforce_tips, 'control', on + free)  # one free card among attached ones decides
    assert tip_distances(card_at(MAX_TIP * 3, root_z=0.2), cards, surf_p, surf_f, 0.1) == []  # rooted above the ear line
    must_fail(enforce_tips, 'control', [])
    must_fail(enforce_tips, 'control', on, expected=2)  # a card fell out of the judged rung
    must_fail(enforce_tips, 'control', on + on, expected=1)  # or one joined it
    enforce_tips('control', on + on, expected=2)
    must_fail(lambda: enforce_tips('lod0', [0.0, 0.0]))  # the pinned count of the band is enforced by default
    must_fail(lambda: enforce_tips('lodH', [0.0] * 3))
    enforce_tips('lod0', [0.0] * EXPECTED_LOWER['lod0'])
    half = np.array([(0.02, 0.02, 0.0), (0.03, 0.02, 0.0), (0.02, 0.02, 0.0), (0.03, 0.02, MAX_TIP * 1.3)], float)
    must_fail(enforce_tips, 'control', tip_distances(half, cards, surf_p, surf_f, 0.1))  # one tip vertex free, one on the head: the farthest decides
    assert 0.0184 * 1.19 <= MAX_TIP <= 0.02633 / 1.19, 'MAX_TIP must keep 19 % of margin from lodH (18.4 mm) and the d2872cb lod0 cards (26.3 mm)'
