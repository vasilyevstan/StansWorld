"""Gate 6b (lod1 closed eye, pure numpy): painted-eye texels visible in the front view of the posed lod1 head.

The posed triangles (Blender's own evaluated mesh) are rasterised along +y on a 0.25 mm grid with a depth buffer; each
visible pixel samples the exported atlas through its UVs. A pixel counts as painted eye when the sampled texel is close to
the iris, pupil or catch-light colour. The closed count must stay at or under LIMIT of the open count."""
import numpy as np

STEP = 0.00025
LIMIT = 0.05
OPEN_MIN = 20000  # painted-eye pixels of the open pose (two eyes, 26,373 measured) at this grid; 'eye rows replaced by skin' fails it
TOL = 28.0
BOX = {'l': (0.014, 0.074, 0.945, 1.005), 'r': (-0.074, -0.014, 0.945, 1.005)}


def visible_eye_pixels(base, tris, uvs, colours, side):
    """Count of painted-eye pixels of one eye's box (tris (n,3,3) xyz posed, uvs (n,3,2) atlas pixels, x right, y down)."""
    return int(eye_mask(base, tris, uvs, colours, side).sum())


def eye_mask(base, tris, uvs, colours, side):
    x0, x1, z0, z1 = BOX[side]
    w, h = int(round((x1 - x0) / STEP)), int(round((z1 - z0) / STEP))
    depth = np.full((h, w), np.inf)
    hit = np.zeros((h, w), bool)
    for t, uv in zip(tris, uvs):
        xz = t[:, [0, 2]]
        c0, c1 = int(np.floor((xz[:, 0].min() - x0) / STEP)), int(np.ceil((xz[:, 0].max() - x0) / STEP))
        r0, r1 = int(np.floor((z1 - xz[:, 1].max()) / STEP)), int(np.ceil((z1 - xz[:, 1].min()) / STEP))
        c0, c1, r0, r1 = max(c0, 0), min(c1, w - 1), max(r0, 0), min(r1, h - 1)
        if c0 > c1 or r0 > r1:
            continue
        m = np.array([[xz[0, 0] - xz[2, 0], xz[1, 0] - xz[2, 0]], [xz[0, 1] - xz[2, 1], xz[1, 1] - xz[2, 1]]])
        if abs(np.linalg.det(m)) < 1e-14:
            continue
        inv = np.linalg.inv(m)
        cc, rr = np.meshgrid(np.arange(c0, c1 + 1), np.arange(r0, r1 + 1))
        dx, dz = x0 + (cc + 0.5) * STEP - xz[2, 0], z1 - (rr + 0.5) * STEP - xz[2, 1]
        l1, l2 = inv[0, 0] * dx + inv[0, 1] * dz, inv[1, 0] * dx + inv[1, 1] * dz
        l3 = 1.0 - l1 - l2
        ok = (l1 >= -1e-6) & (l2 >= -1e-6) & (l3 >= -1e-6)
        if not ok.any():
            continue
        y = l1 * t[0, 1] + l2 * t[1, 1] + l3 * t[2, 1]
        ok &= y < depth[rr, cc]
        if not ok.any():
            continue
        u = l1 * uv[0, 0] + l2 * uv[1, 0] + l3 * uv[2, 0]
        v = l1 * uv[0, 1] + l2 * uv[1, 1] + l3 * uv[2, 1]
        ui = np.clip(np.round(u - 0.5).astype(int), 0, base.shape[1] - 1)
        vi = np.clip(np.round(v - 0.5).astype(int), 0, base.shape[0] - 1)
        px = base[vi, ui, :3].astype(float)
        eye = np.zeros(ok.shape, bool)
        for colour in colours:
            eye |= np.linalg.norm(px - colour, axis=-1) <= TOL
        depth[rr[ok], cc[ok]] = y[ok]
        hit[rr[ok], cc[ok]] = eye[ok]
    return hit
