"""Strand-card root gate (pure numpy): the root edge of every hair card lies on the hair shell (the scalp cap and its locks).

A card's root is its t = 0 edge, the two vertices `card()` builds at its root point (`Shape.roots`). The root distance is
the largest distance of those vertices to the shell surface (sampled on a barycentric grid, so a long triangle does not
hide a gap). A card whose tip touches the shell but whose root floats fails. The limit is a few millimetres."""
import numpy as np

from .controls import must_fail

MAX_ROOT = 0.004  # metres
SPACING = 0.001  # metres between shell samples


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


def surface_samples(points, faces, spacing=0.002, max_k=40):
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
