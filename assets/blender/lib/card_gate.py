"""Strand-card root gate (pure numpy): every hair card is rooted on the hair shell (the scalp cap and its locks).

A card's root distance is the smallest distance from any of its vertices to the shell surface (sampled on a
barycentric grid, so a long triangle does not hide a gap). The limit is a few millimetres."""
import numpy as np

from .controls import must_fail

MAX_ROOT = 0.004  # metres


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


def root_distances(card_points, card_faces, shell_points, shell_faces):
    """Root distance of each card (connected component of the card mesh)."""
    samples = surface_samples(shell_points, shell_faces)
    out = []
    for comp in components(len(card_points), card_faces):
        p = card_points[comp]
        d = np.linalg.norm(p[:, None, :] - samples[None, :, :], axis=2).min()
        out.append(float(d))
    return out


def enforce(band, distances):
    worst = max(distances) if distances else 0.0
    assert worst <= MAX_ROOT, f'{band}: a hair card floats {worst * 1000:.1f} mm from the hair shell (limit {MAX_ROOT * 1000:.0f} mm)'


def negative_controls():
    """A card touching the shell passes; one hovering 15 mm off it fails."""
    shell_p = np.array([(0, 0, 0), (0.1, 0, 0), (0, 0.1, 0)], float)
    shell_f = [(0, 1, 2)]
    card_p = np.array([(0.02, 0.02, 0.0), (0.03, 0.02, 0.05), (0.04, 0.02, 0.0)], float)
    card_f = [(0, 1, 2)]
    enforce('control', root_distances(card_p, card_f, shell_p, shell_f))
    lifted = card_p + np.array([0, 0, 0.015])
    must_fail(enforce, 'control', root_distances(lifted, card_f, shell_p, shell_f))
    must_fail(enforce, 'control', [0.05])
    must_fail(enforce, 'control', [0.0, 0.0, 0.015])  # one floating card among rooted ones decides
    enforce('control', [0.0, 0.003])
