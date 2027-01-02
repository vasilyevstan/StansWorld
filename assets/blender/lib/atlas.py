"""UV island packing and procedural map painting (numpy only, deterministic).

Every primitive of the character is one rectangular island (a unit square in its own UV space).
`Layout.pack` gives each island a pixel rectangle at one uniform texel density, so the density of
every surface is known by construction; `paint` then fills the rectangles with the colour class of
the primitive plus seams, stitching, weave, edge darkening and the tint mask. The same layout is
reused by every band (islands are named by the builder call that made them).
"""

import math

import numpy as np

from . import png

PAGES = {'atlas': 2048, 'hair': 512, 'glass': 512}
DENSITY = {'atlas': 776.0, 'hair': 1400.0, 'glass': 330.0}  # px per metre
PAD = 4
MIN_DENSITY = {'atlas': 796.0}  # px/m every island of the page aims for at lodH (G9 asks 768 of every node)

# name: (sRGB hex, roughness, metallic, tint channel 0/1/2 or -1, cloth)
CLASSES = {
    'skin': ('#e3b48f', 0.55, 0.0, 0, False),
    'hair': ('#4a2b1a', 0.60, 0.0, 0, False),
    'eye_white': ('#f4f1ea', 0.15, 0.0, -1, False),
    'iris': ('#6b4a2a', 0.25, 0.0, -1, False),
    'pupil': ('#0b0b0d', 0.20, 0.0, -1, False),
    'eye_hi': ('#ffffff', 0.10, 0.0, -1, False),
    'lip': ('#c9685f', 0.50, 0.0, -1, False),
    'suit_main': ('#d6d0c4', 0.74, 0.0, 0, True),
    'suit_trim': ('#2f6fbd', 0.66, 0.0, 1, True),
    'suit_accent': ('#f0852d', 0.62, 0.0, 2, True),
    'suit_dark': ('#3a4047', 0.58, 0.0, -1, True),
    'metal': ('#b9c0c7', 0.30, 1.0, -1, False),
    'rubber': ('#24272b', 0.86, 0.0, -1, False),
    'boot_main': ('#3a3f45', 0.62, 0.0, 0, False),
    'boot_trim': ('#f2b632', 0.60, 0.0, 1, False),
    'pack_main': ('#56646f', 0.62, 0.0, 0, True),
    'pack_trim': ('#c9d2d9', 0.60, 0.0, 1, True),
    'pack_accent': ('#e05a47', 0.55, 0.0, 2, True),
    'light_green': ('#8dffb8', 0.40, 0.0, -1, False),
    'light_red': ('#ff6a58', 0.40, 0.0, -1, False),
    'light_cyan': ('#9cefff', 0.40, 0.0, -1, False),
}
EMISSIVE = {'light_green', 'light_red', 'light_cyan', 'eye_hi'}


def page_of(mat):
    return {'hair_card': 'hair', 'glass': 'glass'}.get(mat, 'atlas')


def rgb(hexstr):
    h = hexstr.lstrip('#')
    return np.array([int(h[i:i + 2], 16) for i in (0, 2, 4)], dtype=np.float32)


def _round4(x):
    return max(8, int(math.ceil(x / 4.0)) * 4)


class Layout:
    """Pixel rectangles per island key, packed shelf by shelf per page."""

    def __init__(self):
        self.rect = {}  # key -> (page, x, y, w, h)
        self.fill = {}  # page -> (used_height_px, used_area_px)

    @classmethod
    def pack(cls, islands, density=None):
        self = cls()
        dens = dict(DENSITY, **(density or {}))
        by_page = {}
        for key, isl in islands.items():
            page = page_of(isl['mat'])
            d = dens[page] * isl.get('scale', 1.0)
            by_page.setdefault(page, []).append((key, _round4(isl['w'] * d) + PAD, _round4(isl['h'] * d) + PAD))
        for page, items in by_page.items():
            size = PAGES[page]
            items.sort(key=lambda t: (-t[2], -t[1], t[0]))
            shelves = []  # [y, height, x_free]
            top = 0
            area = 0
            for key, w, h in items:
                if w > size or h > size:
                    raise ValueError(f'island {key} ({w}x{h}px) does not fit the {size}px {page} page')
                fit = [s for s in shelves if s[1] >= h and s[2] + w <= size]
                if fit:
                    shelf = min(fit, key=lambda s: (s[1] - h, s[0]))
                else:
                    if top + h > size:
                        need = sum(iw * ih for _k, iw, ih in items)
                        raise ValueError(f'the {page} page overflows at island {key}: needs '
                                         f'{need / (size * size):.2f} pages of area at {dens[page]:.0f} px/m')
                    shelf = [top, h, 0]
                    shelves.append(shelf)
                    top += h
                self.rect[key] = (page, shelf[2], shelf[0], w - PAD, h - PAD)
                shelf[2] += w
                area += w * h
            self.fill[page] = (top, area)
        return self

    def map_uv(self, key, uv):
        page, x, y, w, h = self.rect[key]
        size = PAGES[page]
        px = x + 1 + uv[0] * (w - 2)
        py = y + 1 + (1.0 - uv[1]) * (h - 2)
        return (px / size, 1.0 - py / size)

    def corner_uvs(self, shape, key_of):
        return [[self.map_uv(key_of(label), uv) for uv in face] for face, label in zip(shape.uvs, shape.labels)]


def _noise(h, w, cell, rng):
    gh, gw = h // cell + 2, w // cell + 2
    g = rng.random((gh, gw)).astype(np.float32)
    ys, xs = np.arange(h) / cell, np.arange(w) / cell
    y0, x0 = ys.astype(int), xs.astype(int)
    fy = (ys - y0).astype(np.float32)[:, None]
    fx = (xs - x0).astype(np.float32)[None, :]
    fy, fx = fy * fy * (3 - 2 * fy), fx * fx * (3 - 2 * fx)
    a = g[y0][:, x0] * (1 - fx) + g[y0][:, x0 + 1] * fx
    b = g[y0 + 1][:, x0] * (1 - fx) + g[y0 + 1][:, x0 + 1] * fx
    return a * (1 - fy) + b * fy


def _srgb_to_linear(c):
    c = c / 255.0
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def normal_from_height(height, strength):
    gy, gx = np.gradient(height.astype(np.float32))
    nx, ny, nz = -gx * strength, gy * strength, np.ones_like(gx)
    n = np.sqrt(nx * nx + ny * ny + nz * nz)
    out = np.stack([nx / n, ny / n, nz / n], axis=-1)
    return np.clip((out * 0.5 + 0.5) * 255.0 + 0.5, 0, 255).astype(np.uint8)


def paint_atlas(layout, islands, post=None):
    """Return {'baseColor','normal','orm','tintMask'} uint8 arrays of the opaque 2K page."""
    size = PAGES['atlas']
    rng = np.random.RandomState(20240611)
    base = np.zeros((size, size, 3), np.float32) + rgb('#808080')
    rough = np.full((size, size), 0.7, np.float32)
    metal = np.zeros((size, size), np.float32)
    ao = np.ones((size, size), np.float32)
    height = np.zeros((size, size), np.float32)
    tint = np.zeros((size, size, 3), np.float32)
    big = _noise(size, size, 64, rng)
    mid = _noise(size, size, 17, rng)
    fine = _noise(size, size, 3, rng)
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    weave = (np.sin(xx * (2 * math.pi / 5.0)) * np.sin(yy * (2 * math.pi / 5.0)) +
             0.5 * np.sin((xx + yy) * (2 * math.pi / 11.0)))
    for key in sorted(layout.rect):
        page, x0, y0, w, h = layout.rect[key]
        if page != 'atlas':
            continue
        name = islands[key]['mat']
        colour, rgh, met, channel, cloth = CLASSES[name]
        s = (slice(y0, y0 + h), slice(x0, x0 + w))
        col = rgb(colour)[None, None, :] * np.ones((h, w, 1), np.float32)
        var = (big[s] - 0.5) * 0.10 + (mid[s] - 0.5) * 0.06 + (fine[s] - 0.5) * 0.03
        col = col * (1.0 + var)[..., None]
        rows = np.arange(h, dtype=np.float32)[:, None]
        cols = np.arange(w, dtype=np.float32)[None, :]
        edge = np.minimum(rows, h - 1 - rows)
        occl = 1.0 - 0.30 * np.exp(-edge / (0.035 * h + 5.0))
        if cloth:
            u = cols / max(w - 1, 1)
            for uc in (0.0, 0.5, 1.0):
                d = np.abs(cols - uc * (w - 1))
                seam = np.exp(-(d / 1.3) ** 2)
                occl = occl * (1.0 - 0.32 * seam)
                height[s] -= (0.9 * seam * np.ones((h, 1), np.float32))
                for side in (-1, 1):
                    dd = np.abs(cols - uc * (w - 1) - side * 5.5)
                    dash = ((rows % 9) < 5) * np.exp(-(dd / 0.9) ** 2)
                    col = col * (1.0 - 0.18 * dash[..., None])
                    height[s] -= 0.5 * dash
            height[s] += 0.55 * weave[s]
            occl = occl * (1.0 - 0.10 * np.exp(-(np.abs(rows - h * 0.5) / (0.06 * h + 3)) ** 2) * (big[s] > 0.55))
        col = col * occl[..., None]
        base[s] = col
        rough[s] = rgh + (fine[s] - 0.5) * 0.10
        metal[s] = met
        ao[s] = 0.35 + 0.65 * occl
        if channel >= 0:
            tint[s][..., channel] = 255.0
            t = tint[s]
            t[..., channel] = 255.0
            tint[s] = t
    normal = normal_from_height(height, 0.35)
    if post is not None:
        post(base)
    base8 = np.clip(base + 0.5, 0, 255).astype(np.uint8)
    orm = np.stack([ao * 255, rough * 255, metal * 255], axis=-1)
    return {
        'baseColor': np.concatenate([base8, np.full((size, size, 1), 255, np.uint8)], axis=-1),
        'normal': normal,
        'orm': np.clip(orm + 0.5, 0, 255).astype(np.uint8),
        'tintMask': np.concatenate([np.clip(tint, 0, 255).astype(np.uint8), np.full((size, size, 1), 255, np.uint8)], axis=-1),
    }


def paint_hair(layout, islands):
    """The alpha-tested strand-card page: strands fade toward the tip; R main, G highlight, B root."""
    size = PAGES['hair']
    rng = np.random.RandomState(77)
    base = np.zeros((size, size, 4), np.float32)
    base[..., :3] = rgb(CLASSES['hair'][0])
    tint = np.zeros((size, size, 4), np.uint8)
    tint[..., 3] = 255
    normal = np.zeros((size, size, 3), np.uint8) + np.array([128, 128, 255], np.uint8)
    orm = np.zeros((size, size, 3), np.float32)
    orm[..., 0], orm[..., 1] = 255, 0.55 * 255
    height = np.zeros((size, size), np.float32)
    for key in sorted(layout.rect):
        page, x0, y0, w, h = layout.rect[key]
        if page != 'hair':
            continue
        s = (slice(y0, y0 + h), slice(x0, x0 + w))
        u = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
        t = np.linspace(1.0, 0.0, h, dtype=np.float32)[:, None]  # 0 at the root (bottom rows), 1 at the tip
        strands = 9
        phase = rng.random(strands).astype(np.float32)
        streak = np.zeros((h, w), np.float32)
        for k in range(strands):
            centre = (k + 0.5) / strands + 0.02 * np.sin(t * 6 + phase[k] * 6)
            width = 0.045 * (1.0 - 0.8 * t) + 0.004
            streak = np.maximum(streak, np.exp(-((u - centre) / width) ** 2))
        alpha = np.clip(streak * 1.6, 0, 1) * np.clip(1.15 - t ** 1.5, 0, 1)
        shade = 0.62 + 0.75 * (rng.random((1, w)).astype(np.float32) * 0.0 + streak) * (0.6 + 0.4 * (1 - t))
        base[s][..., :3] = base[s][..., :3] * shade[..., None]
        base[s][..., 3] = np.where(alpha > 0.5, 255.0, 0.0) * 0 + alpha * 255.0
        tint[s][..., 0] = 255
        tint[s][..., 1] = (streak > 0.3) * 255
        tint[s][..., 2] = (t < 0.5) * 255
        height[s] = streak * 1.0
        orm[s][..., 0] = 0.55 * 255 + 0.45 * 255 * (1 - t)
    base[..., :3] = base[..., :3]
    # Unused texels (alpha 0) carry a soft gradient so the page is not flat; they are never sampled.
    fill = (np.arange(size, dtype=np.float32)[:, None] / size * 40.0)[..., None]
    base[..., :3] = np.where(base[..., 3:4] == 0, base[..., :3] + fill, base[..., :3])
    normal = normal_from_height(height + _noise(size, size, 5, rng) * 0.8, 0.6)
    return {
        'baseColor': np.clip(base + 0.5, 0, 255).astype(np.uint8),
        'normal': normal,
        'orm': np.clip(orm + 0.5, 0, 255).astype(np.uint8),
        'tintMask': tint,
    }


# Glass alpha profile: centre, the outer band at the base of the dome, the two highlight arcs.
GLASS_CENTRE, GLASS_EDGE, GLASS_ARC = 0.10, 0.40, 0.60


def paint_glass(layout, islands):
    """Slight blue-grey tint; alpha rises toward the island edges (a baked fresnel-like rim) and along a streak."""
    size = PAGES['glass']
    rng = np.random.RandomState(99)
    base = np.zeros((size, size, 4), np.float32)
    base[..., :3] = np.array([150, 180, 208], np.float32)
    base[..., 3] = GLASS_CENTRE * 255
    noise = _noise(size, size, 16, rng)
    for key in sorted(layout.rect):
        page, x0, y0, w, h = layout.rect[key]
        if page != 'glass':
            continue
        s = (slice(y0, y0 + h), slice(x0, x0 + w))
        rows = np.arange(h, dtype=np.float32)[:, None]
        cols = np.arange(w, dtype=np.float32)[None, :]
        v = 1.0 - rows / max(h - 1, 1)  # 0 at the base of the dome, 1 at the crown
        u = cols / max(w - 1, 1)  # 0.75 is the front (-Y), 0.625 front right of the character, 0.875 front left
        # a see-through centre, an opaque-ish band along the base (the outer 10 percent of the island)
        base_band = np.clip((0.12 - v) / 0.05, 0.0, 1.0)
        base_band = np.where(v <= 0.07, 1.0, base_band)
        alpha = GLASS_CENTRE + (GLASS_EDGE - GLASS_CENTRE) * base_band
        # two painted highlight arcs (long one upper left of the face, short one lower right)
        arc1 = np.exp(-((v - (0.66 + 0.9 * (u - 0.64) ** 2 * 2.0)) / 0.018) ** 2) * np.clip((u - 0.56) / 0.04, 0, 1) \
            * np.clip((0.72 - u) / 0.04, 0, 1)
        arc2 = np.exp(-((v - (0.44 - 0.9 * (u - 0.86) ** 2 * 2.0)) / 0.014) ** 2) * np.clip((u - 0.82) / 0.03, 0, 1) \
            * np.clip((0.90 - u) / 0.03, 0, 1)
        streak = np.maximum(arc1, 0.8 * arc2)
        alpha = alpha + (GLASS_ARC - alpha) * streak + 0.02 * (noise[s] - 0.5)
        base[s][..., 3] = np.clip(alpha, 0, 1) * 255
        base[s][..., :3] = base[s][..., :3] * (1.0 - streak[..., None]) + np.array([240, 248, 255], np.float32) * streak[..., None]
    normal = normal_from_height(noise * 2.0, 0.6)
    orm = np.zeros((size, size, 3), np.float32)
    orm[..., 0], orm[..., 1], orm[..., 2] = 255, 0.06 * 255 + (noise - 0.5) * 24, 0
    return {
        'baseColor': np.clip(base + 0.5, 0, 255).astype(np.uint8),
        'normal': normal,
        'orm': np.clip(orm + 0.5, 0, 255).astype(np.uint8),
    }


def paint_dot(base, cx, cy, radius_px, colour, alpha=1.0, soft_px=None):
    """Paint a soft-edged disc of `colour` into the atlas base colour (used for the face features)."""
    size = base.shape[0]
    r = int(math.ceil(radius_px)) + 2
    x0, x1 = max(0, int(cx) - r), min(size, int(cx) + r + 1)
    y0, y1 = max(0, int(cy) - r), min(size, int(cy) + r + 1)
    yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    d = np.sqrt((xx - cx) ** 2 + ((yy - cy)) ** 2)
    ramp = np.clip((radius_px - d) / soft_px, 0, 1) if soft_px else np.clip((radius_px - d) / 1.5 + 0.5, 0, 1)
    a = ramp[..., None] * alpha
    base[y0:y1, x0:x1, :3] = base[y0:y1, x0:x1, :3] * (1 - a) + np.asarray(colour, np.float32) * a


def write_maps(out_dir, pages, stem_dir='maps'):
    """Write the three pages as PNGs below `out_dir/maps` and return the materials.json content."""
    from pathlib import Path
    maps = Path(out_dir) / stem_dir
    maps.mkdir(parents=True, exist_ok=True)
    materials = {}
    names = {'atlas': 'cosmo_atlas', 'hair': 'cosmo_hair', 'glass': 'cosmo_glass'}
    tinted = {'atlas': True, 'hair': True, 'glass': False}
    for page, files in pages.items():
        entry = {}
        for slot, pixels in files.items():
            rel = f'{stem_dir}/{page}_{slot}.png'
            png.write_png(maps / f'{page}_{slot}.png', pixels)
            entry[slot] = rel
        entry['tinted'] = tinted[page]
        materials[names[page]] = entry
    return {'version': 1, 'materials': materials}
