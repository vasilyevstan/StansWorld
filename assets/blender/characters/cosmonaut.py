"""The male Small Cosmonaut (catalog archetype 1): geometry, UV islands, maps, materials, export.

Run: Blender -b --factory-startup --python-exit-code 1 -P cosmonaut.py -- --out <stage dir>
The contact-sheet runner imports `build_character` instead. Units are metres, Z up, the character
faces -Y, its left side is +X. All four bands come from the same parametric code: a band only
chooses how many segments, rings and optional primitives it builds, so every band shares one UV
layout (islands are named by the builder call that made them, see lib/shapes.py). A band may skip
whole call lines or trailing loop iterations, never middle ones.
"""

import json
import copy
import math
import sys
from pathlib import Path

import bpy
import mathutils
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib import atlas, bodies, rigspec, shapes, lids as lids_mod  # noqa: E402
from lib.shapes import Shape, capsule, card, disc, ellipsoid, path_tube, pillbox, stations_loft  # noqa: E402

BAND_DETAIL = {'lodH': 1.0, 'lod0': 0.45, 'lod1': 0.24, 'lod2': 0.06}
LEVEL = {'lodH': 3, 'lod0': 2, 'lod1': 1, 'lod2': 0}
ALL_BANDS = ('lodH', 'lod0', 'lod1', 'lod2')

NODES = [
    'body',
    'top_01_cosmonaut_suit',
    'bottom_01_cosmonaut_suit',
    'shoes_01_cosmonaut_boots',
    'headwear_01_cosmonaut_dome',
    'back_01_cosmonaut_backpack',
    'hair_03_short',
    'hair_03_short_cropped',
]
# Named detail nodes per part, built at lodH and lod0 (lod1 and lod2 bake them into the part mesh and the maps).
DETAILS = {
    'body': ['eyes', 'eyelids', 'brows', 'nose', 'lips', 'ears'],
    'top_01_cosmonaut_suit': ['collar', 'cuffs', 'belt', 'chest_panel', 'patches', 'hoses', 'zip', 'elbow_pads',
                              'pockets', 'fingers'],
    'bottom_01_cosmonaut_suit': ['hems', 'knee_pads', 'pockets'],
    'shoes_01_cosmonaut_boots': ['soles', 'treads', 'buckles'],
    'headwear_01_cosmonaut_dome': ['rim', 'lamps', 'connectors'],
    'back_01_cosmonaut_backpack': ['valves', 'straps', 'antenna'],
    'hair_03_short': ['cards', 'flyaways'],
    'hair_03_short_cropped': [],
}
REGIONS = ['head', 'torso', 'arms', 'hands', 'hips', 'legs', 'feet']  # the catalog's region order
PAGE_MATERIAL = {'atlas': 'cosmo_atlas', 'hair': 'cosmo_hair', 'glass': 'cosmo_glass'}

HEAD_C = np.array(rigspec.HEAD_CENTER)
HEAD_R = np.array([0.178, 0.170, 0.200])
CHEEK = 0.20
UNDER = 0.012  # the bare body is this much smaller than the suit over it, so no skin shows through it

DOME_C = 0.99
DOME_RXY, DOME_RZ = 0.2235, 0.272
DOME_BASE_Z = 0.83
RIM_Z0, RIM_Z1, RIM_R = 0.765, 0.830, 0.186
HAIR_DOME_CLEAR = 0.006
EYE_X = 0.050
EYE_RZ = 0.036
CROTCH_Z = 0.35
BROW_R = 0.0072
HAIR_C = HEAD_C + (0, 0.006, 0.012)
HAIR_R = np.array([0.186, 0.180, 0.204])


def _finger_names(side):
    return [j['name'] for j in rigspec.load_spec()['joints'] if j['name'].endswith(f'_{side}') and any(
        k in j['name'] for k in ('thumb', 'index', 'middle', 'ring', 'pinky'))]


def skin_rules():
    names = rigspec.joint_names()
    pick = lambda *keys: [n for n in names if any(k in n for k in keys)]  # noqa: E731
    fingers = _finger_names('l') + _finger_names('r')
    return {
        'head': (pick('neck', 'head'), {'j05_head': 8.0}),
        'torso': (pick('pelvis', 'spine', 'neck', 'clavicle', 'upper_arm'), None),
        'hips': (pick('root', 'pelvis', 'spine1', 'thigh'), None),
        'arms': (pick('clavicle', 'upper_arm', 'forearm', 'hand_'), None),
        'hands': (pick('forearm', 'hand_') + fingers, None),
        'legs': (pick('pelvis', 'thigh', 'shin', 'foot_'), None),
        'feet': (pick('shin', 'foot_', 'toe'), None),
        'boot': (pick('shin', 'foot_', 'toe'), {'j15_shin_l': 1.5, 'j19_shin_r': 1.5}),
        'rigid_head': (['j05_head'], None), **lids_mod.SKIN_RULES,
        'hair': (['j05_head'], None),
        'pack': (['j03_spine2'], None),
        'antenna': (['j03_spine2', 'j41_antenna_1', 'j42_antenna_2'], None),
    }


# ---- shape helpers ----------------------------------------------------------------------------

def head_deform(pts):
    """Round skull to a narrower jaw: the lower half tapers toward the chin."""
    out = np.array(pts, float)
    local = out - HEAD_C
    t = np.clip(-local[:, 2] / HEAD_R[2], 0.0, 1.0)
    f = 1.0 - CHEEK * t ** 1.6
    out[:, 0] = HEAD_C[0] + local[:, 0] * f
    out[:, 1] = HEAD_C[1] + local[:, 1] * f
    return out


def brow_path(s):
    """Brow centre line on the head; the -x brow is the exact mirror of the +x brow."""
    pts = []
    for i in range(5):
        px = EYE_X + (i - 2) * 0.016
        pz = 1.040 + 0.004 * (1 - abs(i - 2) / 2) + 0.0025 * (i - 2)
        pts.append((s * px, head_surface_y(px, pz) - 0.002, pz))
    return pts


def head_surface_y(x, z):
    """Front (-Y) surface of the deformed head at (x, z)."""
    dz = z - HEAD_C[2]
    t = min(max(-dz / HEAD_R[2], 0.0), 1.0)
    f = 1.0 - CHEEK * t ** 1.6
    inside = 1.0 - (x / (HEAD_R[0] * f)) ** 2 - (dz / HEAD_R[2]) ** 2
    return HEAD_C[1] - HEAD_R[1] * f * math.sqrt(max(inside, 0.0))


def front_skin_probe(shape):
    """Ray cast of the front (-Y) skin of a shape as built: (x, z) -> y, or None where no face is hit."""
    from mathutils import Vector
    from mathutils.bvhtree import BVHTree
    tris = [(f[0], f[i], f[i + 1]) for f in shape.faces for i in range(1, len(f) - 1)]
    tree = BVHTree.FromPolygons([tuple(p) for p in shape.points()], tris)

    def probe(x, z):
        hit = tree.ray_cast(Vector((x, -0.6, z)), Vector((0, 1, 0)))
        return None if hit[0] is None else hit[0].y
    return probe


def torso_at(z, inflate=0.0):
    torso = bodies.spec()['torso']  # z, half width, half depth of the bare torso of the current body (lib/bodies.py)
    zs = [t[0] for t in torso]
    w = float(np.interp(z, zs, [t[1] for t in torso]))
    d = float(np.interp(z, zs, [t[2] for t in torso]))
    k = 1.0 if w > 0 else 0.0
    return (0.0, 0.0, z), d + inflate * k, w + inflate * k  # (position, r_front, r_side)


def suit_y(x, z, inflate=0.016):
    """Front (-Y) surface of the suit torso at (x, z)."""
    _pos, d, w = torso_at(z, inflate)
    return -d * math.sqrt(max(1.0 - (x / w) ** 2, 0.0))


class Parts:
    """One catalog node at one band: the main mesh plus its named detail meshes."""

    def __init__(self, node, band):
        self.node, self.band = node, band
        self.main = Shape(node)
        self.det = {}
        self.sink = Shape('sink')  # primitives a band does not keep land here and are dropped
        self.marks = {}
        self.lid_patches = []  # lod1: one record per closed-eye patch half (weights, bind clearances, closed positions)

    def d(self, name, keep_level=None):
        """Target for a detail. At lodH and lod0 it is its own node; below that it is baked into the
        main mesh when the band is at least `keep_level`, else dropped."""
        level = LEVEL[self.band]
        if level >= 2:
            if name not in self.det:
                self.det[name] = Shape(f'{self.node}__{name}')
            return self.det[name]
        if keep_level is not None and level >= keep_level:
            return self.main
        return self.sink


class Builder:
    def __init__(self, band):
        self.band = band
        self.q = BAND_DETAIL[band]
        self.level = LEVEL[band]

    def seg(self, n):
        floor = (4, 8, 6, 8)[self.level]
        return max(floor, 2 * round(n * self.q / 2))

    def rings(self, n):
        return max((1, 2, 2, 3)[self.level], round(n * self.q))

    def pick(self, h, z, one, two):
        return (two, one, z, h)[self.level]

    @property
    def under(self):
        """Coarser suits cut deeper chords, so the bare body hides further under them."""
        return (0.036, 0.030, 0.022, UNDER)[self.level]


def arm_dir(s):
    return rigspec._arm_dir(s)


HAND_ROLL = 35.0  # degrees about the forearm axis, modelled in the mesh (the rig and the A30 pose are unchanged)


LEGACY_WRIST = False  # True leaves the lod2 sleeve open at the wrist (round 3): the body gate's small-gap control
LEGACY_HAND = False  # True rebuilds the round-4 hand (flat palm rolled 35 deg): the turntable gate's negative control
LEGACY_HAIRCAP = False  # True rebuilds the 1b471ef lod1/lod2 hair cap (facets inside the skull): the hair cover control
LEGACY_BOOT = False  # True rebuilds the 1b471ef lod2 boot (pointed cone ends): the boot gate's negative control
LEGACY_DECALS = False  # True puts the flag and patches back under the pack straps (1b471ef): the decal gate's control
LEGACY_CARDS = False  # True leaves the strand cards where 1b471ef put them (up to 9 mm off the hair shell): the card gate's control
LEGACY_ROOTS = False  # True anchors each card by its vertex nearest the shell (1a1d71c: root edge up to 14.7 mm off): the card gate's control
LEGACY_CAP1A = False  # True rebuilds the 1a1d71c lod1 hair cap (45/192/0 skin pixels in the back region): the hair cover control
PROBE_TIP_ROOTS = False  # True records each card's TIP vertices as its roots (the closure-2 liar probe for the card gates)
LEGACY_LOCKS = False  # True keeps the 7fbb69c lod0 lock rows (25..36 mm off the head): the lock gate's control
LEGACY_LOWER = False  # True leaves the three lower-rung lod0 cards at their d2872cb length (tips 26.3 mm off the head): the tip gate's control
LOWER_SCALE = 0.7  # lod0: the lower-rung cards keep this fraction of their length
LEGACY_SNAP_RECORD = False  # True snaps the recorded root pair, not the UV-derived one (the d2872cb snap): the card gate's control


def roll_blocks(shape, first, origin, axis, s, degrees=None):
    """Roll the vertex blocks added since `first` about the line through `origin` along `axis`; the sign turns the
    palm normal (-s, 0, 0) toward the front (-y), so the two hands are exact mirrors."""
    k = shapes.unit(axis)
    normal = np.array([-s, 0.0, 0.0])
    sign = 1.0 if np.dot(np.cross(k, normal), (0.0, -1.0, 0.0)) > 0 else -1.0
    a = math.radians(HAND_ROLL if degrees is None else degrees) * sign
    for i in range(first, len(shape.verts)):
        v = shape.verts[i] - origin
        shape.verts[i] = origin + v * math.cos(a) + np.cross(k, v) * math.sin(a) + np.outer(v @ k, k) * (1 - math.cos(a))


def frame_z(d):
    """Axes rows for an ellipsoid whose long axis is `d`: (thickness, width, length)."""
    e_z = shapes.unit(d)
    e_y = np.array([0.0, 1.0, 0.0])
    e_x = shapes.unit(np.cross(e_y, e_z))
    return np.array([e_x, e_y, e_z])


# ---- body -------------------------------------------------------------------------------------

def build_body(b):
    out = Parts('body', b.band)
    sh = out.main
    P = rigspec.joint_positions()
    LH, LM, LE = bodies.spec()['limb']
    S, R = b.seg, b.rings
    Hd = (lambda n: 4) if b.level == 0 else S  # regions the suit hides keep their primitive but stay minimal at lod2
    t = Shape()
    ellipsoid(t, HEAD_C, HEAD_R, b.pick(40, 28, 10, 16), b.pick(26, 14, 6, 4), 'skin', 'head')
    t.set_points(head_deform(t.points()))
    sh.merge(t)
    out.marks['head'] = sh.labels[-1]
    capsule(sh, (0, 0, 0.715), (0, 0, 0.83), 0.058, 0.056, S(20), R(4), 'skin', 'head', mid=b.pick(2, 2, 1, 1))
    hip_st = [torso_at(z, -b.under) for z in (0.335, 0.345, 0.385, 0.42)]
    tor_st = [torso_at(z, -b.under) for z in (0.42, 0.50, 0.60, 0.68, 0.722, 0.738, 0.745)]
    stations_loft(sh, hip_st, Hd(32), 'skin', 'hips')
    stations_loft(sh, tor_st, Hd(32), 'skin', 'torso')
    k = b.under * 0.6
    for s in (1, -1):
        side = 'l' if s == 1 else 'r'
        n = 6 if s == 1 else 10
        sh_p, el, wr = (P[f'j{n + 1:02d}_upper_arm_{side}'][0], P[f'j{n + 2:02d}_forearm_{side}'][0],
                        P[f'j{n + 3:02d}_hand_{side}'][0])
        m = b.pick(2, 2, 1, 1)
        if b.level == 0 and s == -1:
            continue  # lod2: the right limbs are hidden under the suit and boots; each region keeps its left limb
        capsule(sh, sh_p, el, (0.052 - k) * LH, (0.046 - k) * LM, Hd(20), R(5), 'skin', 'arms', mid=m)
        capsule(sh, el, wr, (0.046 - k) * LM, (0.040 - k) * LE, Hd(20), R(4), 'skin', 'arms', cap0=False, cap1=False, mid=m)
        d = arm_dir(s)
        n_hand = len(sh.verts)
        ellipsoid(sh, wr + d * 0.020, (0.010, 0.022, 0.019), Hd(20), R(12), 'skin', 'hands', axes=frame_z(d))
        roll_blocks(sh, n_hand, wr, d, s, None if (LEGACY_HAND or b.level <= 1) else 0.0)  # rolled like the glove
        leg_n = 14 if s == 1 else 18
        hip, knee, ankle = (P[f'j{leg_n:02d}_thigh_{side}'][0], P[f'j{leg_n + 1:02d}_shin_{side}'][0],
                            P[f'j{leg_n + 2:02d}_foot_{side}'][0])
        capsule(sh, hip, knee, (0.062 - k) * LH, (0.052 - k) * LM, Hd(20), R(5), 'skin', 'legs', mid=m)
        capsule(sh, knee, ankle, (0.052 - k) * LM, (0.042 - k) * LE, Hd(20), R(4), 'skin', 'legs', mid=m)
        x = ankle[0]
        foot = [((x, 0.092, 0.045), 0, 0), ((x, 0.086, 0.047), 0.040, 0.040), ((x, 0.05, 0.05), 0.048, 0.050),
                ((x, -0.02, 0.046), 0.050, 0.040), ((x, -0.09, 0.040), 0.050, 0.034),
                ((x, -0.15, 0.034), 0.042, 0.028), ((x, -0.175, 0.030), 0, 0)]
        if b.level == 0:  # lod2 boots have no sole; lift the foot so it stays inside the boot
            foot = [((q[0][0], q[0][1], q[0][2] + 0.014), q[1], q[2]) for q in foot]
        stations_loft(sh, foot, Hd(20), 'skin', 'feet', front=(1, 0, 0))

    # eyes: sunk into the head so about 37 percent of the eyeball shows
    eyes, lids = out.d('eyes'), out.d('eyelids')
    skin_y = front_skin_probe(out.main) if b.level == 1 else None
    rX, rY, rZ = 0.024, 0.024, EYE_RZ
    for s in (1, -1):
        x, z = EYE_X * s, 0.975
        cy = head_surface_y(x, z) + 0.30 * rY
        if skin_y is not None:
            head = out.marks['head']
            out.lid_patches.extend(lids_mod.lod1_patches(
                out.main, (x, cy, z), 'l' if s > 0 else 'r',
                lambda dx, h, x=x, cy=cy, z=z, s=s: (lambda y: None if y is None else (y - cy) * 1000.0)(skin_y(x + s * dx / 1000.0, z + h / 1000.0)),
                head, (out.main.islands[head]['w'], out.main.islands[head]['h'])))
        ey = cy - rY
        ellipsoid(eyes, (x, cy, z), (rX, rY, rZ), S(20), R(12), 'eye_white', 'rigid_head')
        ellipsoid(eyes, (x, ey + 0.002, z), (0.0165, 0.005, 0.0165), S(20), R(10), 'iris', 'rigid_head')
        ellipsoid(eyes, (x, ey + 0.0012, z), (0.0085, 0.005, 0.0085), S(14), R(8), 'pupil', 'rigid_head')
        ellipsoid(eyes, (x + 0.0062, ey + 0.0005, z + 0.0068), (0.0052, 0.005, 0.0052), S(10), R(6), 'eye_hi',
                  'rigid_head')
        ellipsoid(lids, (x, cy, z), (rX * 1.07, rY * 1.20, rZ * 1.07), S(24), R(8), 'skin', 'rigid_head',
                  phi=(37.0, 90.0)); lids_mod.lid_shells(lids, (x, cy, z), 'l' if s > 0 else 'r', S(24), R(8), out.marks['head'], (sh.islands[out.marks['head']]['w'], sh.islands[out.marks['head']]['h']), b.level)
    brows = out.d('brows')
    for s in (1, -1):
        brow = brow_path(s)
        path_tube(brows, brow, BROW_R, S(8), 'hair', 'rigid_head'); lids_mod.lash_ribbon(lids, (EYE_X * s, head_surface_y(EYE_X * s, 0.975) + 0.30 * 0.024, 0.975), 'l' if s > 0 else 'r', b.level, brows, next(iter(brows.islands)))
    ellipsoid(out.d('nose'), (0, head_surface_y(0, 0.945) + 0.002, 0.945), (0.016, 0.019, 0.016), S(14), R(8),
              'skin', 'rigid_head')
    smile = []
    for i in range(7):
        x = (i - 3) * 0.0115
        z = 0.905 + 0.016 * (x / 0.0345) ** 2
        smile.append((x, head_surface_y(x, z) - 0.002, z))
    path_tube(out.d('lips'), smile, 0.0055, S(8), 'lip', 'rigid_head')
    ears = out.d('ears')
    for s in (1, -1):
        ellipsoid(ears, (0.172 * s, 0.006, 0.985), (0.013, 0.028, 0.034), S(14), R(8), 'skin', 'rigid_head')
    return out


# ---- suit -------------------------------------------------------------------------------------

def build_suit_top(b):
    out = Parts('top_01_cosmonaut_suit', b.band)
    sh = out.main
    P = rigspec.joint_positions()
    LH, LM, LE = bodies.spec()['limb']
    S, R = b.seg, b.rings
    st = [torso_at(float(z), 0.016) for z in np.linspace(0.385, 0.734, max(R(9), 5))]
    if b.level == 0:  # lod2 drops the collar detail; the torso loft runs up over the neck instead
        st = st + [((0, 0, 0.745), 0.066, 0.07), ((0, 0, 0.792), 0.062, 0.064)]
    stations_loft(sh, st, S(36), 'suit_main', 'torso', cap_start=False, cap_end=False)
    collar = out.d('collar', 1)
    stations_loft(collar, [((0, 0, 0.722), 0.098, 0.104), ((0, 0, 0.738), 0.098, 0.104), ((0, 0, 0.752), 0.080, 0.086),
                           ((0, 0, 0.764), 0.064, 0.066), ((0, 0, 0.792), 0.063, 0.065)], S(32), 'suit_trim', 'torso',
                  p=2.0, cap_start=False,
                  cap_end=False)
    belt = out.d('belt', 1)
    bz = bodies.spec()['belt_dz']  # a per-body fit: the ring sits this much higher and follows the torso width
    fit = (lambda z: bodies.torso_ratio(z)) if bodies.spec()['belt_fit'] else (lambda z: 1.0)
    stations_loft(belt, [((0, 0, 0.425 + bz), 0.090, 0.165 * fit(0.425 + bz)),
                         ((0, 0, 0.462 + bz), 0.120, 0.160 * fit(0.462 + bz))], S(36), 'suit_trim', 'torso',
                  p=2.3)
    pillbox(belt, (0, -0.110, 0.443 + bz), (0.022, 0.026, 0.008), S(16), 'metal', 'torso', axis_dir=(0, -1, 0),
            front=(0, 0, 1))
    panel = out.d('chest_panel', 1)
    pillbox(panel, (0, -0.126, 0.602), (0.036, 0.047, 0.010), S(16), 'suit_dark', 'torso', axis_dir=(0, -1, 0),
            front=(0, 0, 1), p=5.0)
    pillbox(panel, (0, -0.1345, 0.618), (0.013, 0.030, 0.003), S(12), 'light_cyan', 'torso', axis_dir=(0, -1, 0),
            front=(0, 0, 1))
    for mat, dx in (('suit_accent', -0.025), ('light_green', 0.0), ('light_red', 0.025)):
        ellipsoid(panel, (dx, -0.1345, 0.584), (0.0085, 0.0045, 0.0085), S(12), R(5), mat, 'torso')
    patches = out.d('patches')
    f0 = len(patches.faces)
    fx, fz = (0.088, 0.642) if LEGACY_DECALS else (0.062 * bodies.torso_ratio(0.672), 0.672)  # inside the strap (x 0.089..0.121), clear of the panel
    ny = suit_y(fx, fz)
    disc(patches, (fx, ny - 0.002, fz), (0.35, -0.93, 0), 0.024 if LEGACY_DECALS else 0.02, 0.006, S(20), 'suit_trim', 'torso')
    fm = len(patches.faces)
    disc(patches, (fx, ny - 0.005, fz), (0.35, -0.93, 0), 0.015 if LEGACY_DECALS else 0.0125, 0.006, S(20), 'suit_accent', 'torso')
    f1 = len(patches.faces)
    px0 = -0.088 if LEGACY_DECALS else -0.064 * bodies.torso_ratio(0.672)
    bounds = [f1]
    for i, mat in enumerate(('suit_trim', 'suit_main', 'suit_accent')):
        pz = (0.642 if LEGACY_DECALS else 0.672) + 0.009 * (1 - i)
        pillbox(patches, (px0, suit_y(px0, pz) - 0.003, pz), (0.0045, 0.022 if LEGACY_DECALS else 0.02, 0.0045), S(8), mat, 'torso',
                axis_dir=(0, -1, 0), front=(0, 0, 1), p=3.0)
        bounds.append(len(patches.faces))
    # the named identities the decal gate judges, one face range per primitive
    out.marks['decals'] = {'flag': [(f0, fm), (fm, f1)], 'patch': list(zip(bounds[:-1], bounds[1:]))}
    zip_ = out.d('zip')
    path_tube(zip_, [(0.0, suit_y(0, z) - 0.002, z) for z in np.linspace(0.73, 0.47, 6)], 0.0045, S(8), 'metal', 'torso')
    pillbox(zip_, (0, suit_y(0, 0.715) - 0.006, 0.705), (0.010, 0.0055, 0.003), S(8), 'metal', 'torso',
            axis_dir=(0, -1, 0), front=(0, 0, 1))
    pockets = out.d('pockets')
    for s in (1, -1):
        px, pz = 0.105 * s * bodies.torso_ratio(0.53), 0.53
        pillbox(pockets, (px, suit_y(px, pz) - 0.001, pz), (0.032, 0.036, 0.006), S(12), 'suit_main', 'torso',
                axis_dir=(0, -1, 0), front=(0, 0, 1), p=4.0)
        pillbox(pockets, (px, suit_y(px, pz + 0.022) - 0.005, pz + 0.022), (0.006, 0.034, 0.003), S(8), 'suit_accent',
                'torso', axis_dir=(0, -1, 0), front=(0, 0, 1), p=3.0)
    hoses = out.d('hoses')
    for s in (1, -1):
        conn = (0.052 * s * bodies.torso_ratio(0.57), -0.133, 0.566)
        capsule(hoses, (conn[0], conn[1] + 0.016, conn[2]), (conn[0], conn[1] - 0.008, conn[2]), 0.0165, 0.0165,
                S(12), R(2), 'metal', 'torso', cap0=False, front=(0, 0, 1))
        path = [(s * 0.176 * bodies.torso_ratio(0.57) * math.sin(th), -0.135 * math.cos(th) - 0.002, 0.57 - 0.03 * math.sin(th * 0.5))
                for th in np.linspace(0.55, 2.55, 11)]
        path_tube(hoses, [conn] + path[1:], 0.0115, S(10), 'suit_dark', 'torso')
    cuffs = out.d('cuffs', 1)
    pads = out.d('elbow_pads')
    fingers = out.d('fingers')
    for s in (1, -1):
        side = 'l' if s == 1 else 'r'
        n = 6 if s == 1 else 10
        sh_p, el, wr = (P[f'j{n + 1:02d}_upper_arm_{side}'][0], P[f'j{n + 2:02d}_forearm_{side}'][0],
                        P[f'j{n + 3:02d}_hand_{side}'][0])
        d = arm_dir(s)
        capsule(sh, sh_p, el, 0.067 * LH, 0.061 * LM, S(24), R(6), 'suit_main', 'arms')
        capsule(sh, el, wr - d * 0.008, 0.061 * LM, 0.054 * LE, S(24), R(4), 'suit_main', 'arms', cap0=False, cap1=(b.level == 0 and not LEGACY_WRIST))
        capsule(cuffs, wr - d * 0.032, wr + d * 0.010, 0.0615 * LE, 0.0615 * LE, S(24), R(2), 'suit_trim', 'arms',
                cap0=False, cap1=False, mid=1)
        # elbow pad on the back of the elbow: rounded pad, raised rim, centre seam
        epos = np.array([el[0] + 0.004 * s, 0.062, el[2]])
        pillbox(pads, epos, (0.034, 0.030, 0.0085), S(12), 'suit_dark', 'arms', axis_dir=(0, 1, 0), front=(0, 0, 1), p=4.0)
        rim = [epos + np.array([0.030 * math.cos(a), 0.0078, 0.034 * math.sin(a)]) for a in np.linspace(0, 2 * math.pi, 13)]
        path_tube(pads, rim, 0.0032, S(6), 'suit_accent', 'arms', cap=False)
        path_tube(pads, [epos + (-0.026, 0.0095, 0), epos + (0.026, 0.0095, 0)], 0.0022, S(6), 'metal', 'arms')
        # a flat palm that ends at the knuckles; the thumb is short and thick and starts at the palm base.
        # The whole hand is modelled rolled HAND_ROLL degrees about the forearm axis (palm turned toward the front).
        n_sh, n_fg = len(sh.verts), len(fingers.verts)
        mitten = b.level >= 2 and not LEGACY_HAND  # lodH and lod0: a bulky rounded mitten, no flat plate
        palm = ((0.044, (0.0235, 0.031, 0.044)) if mitten else
                (0.064, (0.022, 0.032, 0.064)) if b.level == 1 and not LEGACY_HAND else  # lod1: a long rounded mitt
                (0.024 if b.level else 0.022, (0.0175, 0.031, 0.027 if b.level else 0.036)))
        if b.level == 0 and not LEGACY_HAND:
            # lod2: a blunt box mitt with flat ends instead of a diamond with pointed tips
            mitt = [(wr + d * 0.004, 0.0265, 0.0265), (wr + d * 0.040, 0.0335, 0.0335), (wr + d * 0.074, 0.030, 0.030)]
            mitt = [(mitt[0][0], 0, 0)] + mitt + [(mitt[-1][0], 0, 0)]  # poles on the end rings: flat fans, no cap islands
            palm_call = (stations_loft, (sh, mitt, S(20), 'suit_main', 'hands'),
                         dict(p=4.0, front=(0.7071, 0.0, 0.7071)))
        else:
            palm_call = (ellipsoid, (sh, wr + d * palm[0], palm[1], S(20), R(12), 'suit_main', 'hands'),
                         dict(axes=frame_z(d)))
        palm_call[0](*palm_call[1], **palm_call[2])  # one call site, so both shapes share the palm's UV island
        base = 44 if side == 'l' else 54
        inward = np.array([-s, 0.0, 0.0])
        t_root = wr + d * 0.006 + np.array([0.0, -0.022, 0.0]) + inward * 0.010
        t_tip = wr + d * 0.034 + np.array([0.0, -0.036, 0.0]) + inward * 0.012
        capsule(fingers, t_root, t_tip, 0.0130 * (1.15 if mitten else 1.0), 0.0105 * (1.15 if mitten else 1.0), S(10), R(3), 'suit_main', 'hands', mid=1)
        for i, fname in enumerate(('index', 'middle', 'ring', 'pinky'), start=1):
            a1, a2 = P[f'j{base + 2 * i:02d}_{fname}_1_{side}'], P[f'j{base + 2 * i + 1:02d}_{fname}_2_{side}']
            r = (0.0098 if fname != 'pinky' else 0.0090) * (1.2 if mitten else 1.0)
            root = a1[0] - d * 0.014

            def grow(q):
                return root + (q - root) * 1.27  # fingers 27 percent longer than the rig phalanges

            tip = grow(a1[1]) if b.level == 3 else grow(a2[1])  # two phalanges per finger at lodH, one tapered capsule at lod0
            capsule(fingers, root, tip, r, r * (0.96 if b.level == 3 else 0.88), S(10), R(3), 'suit_main', 'hands', mid=1)
            if b.level == 3:
                capsule(fingers, grow(a2[0]), grow(a2[1]), r * 0.96, r * 0.88, S(10), R(3), 'suit_main', 'hands', mid=1)
        angle = None if not mitten else 0.0
        roll_blocks(sh, n_sh, wr, d, s, angle)
        roll_blocks(fingers, n_fg, wr, d, s, angle)
    return out


def build_suit_bottom(b):
    out = Parts('bottom_01_cosmonaut_suit', b.band)
    sh = out.main
    P = rigspec.joint_positions()
    (LH, LM, LE), dx_leg = bodies.spec()['limb'], rigspec.LEG_X - 0.085
    S, R = b.seg, b.rings
    st = [torso_at(max(float(z), 0.3451), 0.014) for z in np.linspace(0.300, 0.47, R(7))]
    st[0] = ((0, 0, 0.300), st[0][1] * 0.9, st[0][2] * 0.9)
    if b.level == 0:  # lod2: too few rings to follow the body; a full-width base stops skin showing at the crotch
        top = torso_at(0.47, 0.014)
        base = torso_at(0.3451, 0.014)
        st = [((0, 0, 0.275), base[1], base[2]), ((0, 0, 0.47), top[1], top[2])]
    stations_loft(sh, st, S(36), 'suit_main', 'hips', cap_start=True, cap_end=False)
    hems = out.d('hems', 1)
    pads = out.d('knee_pads')
    pockets = out.d('pockets')
    # flat crotch: a front seam down the middle of the pelvis and an inseam on each leg, both flush with the suit
    d0 = torso_at(0.3451, 0.014)[1]

    def front_d(z):
        return d0 * (0.9 + 0.1 * (z - 0.300) / 0.0451) if z < 0.3451 else torso_at(z, 0.014)[1]

    path_tube(hems, [(0.0, -front_d(z) - 0.002, z) for z in np.linspace(0.385, 0.306, 5)], 0.0028, S(6),
              'suit_dark', 'hips')
    for s in (1, -1):
        inseam = []
        for z in np.linspace(0.335, 0.175, 5):
            t = (0.36 - z) / 0.16
            inseam.append((s * (rigspec.LEG_X + 0.005 * t - (0.072 - 0.008 * t) * (LH + (LM - LH) * t) + 0.0005), 0.0, z))
        path_tube(hems, inseam, 0.0028, S(6), 'suit_dark', 'legs')
    for s in (1, -1):
        side = 'l' if s == 1 else 'r'
        n = 14 if s == 1 else 18
        hip, knee = P[f'j{n:02d}_thigh_{side}'][0], P[f'j{n + 1:02d}_shin_{side}'][0]
        capsule(sh, hip, knee, 0.072 * LH, 0.064 * LM, S(24), R(6), 'suit_main', 'legs')
        hem = np.array([knee[0], 0.0, 0.145])
        capsule(sh, knee, hem, 0.064 * LM, 0.061 * LE, S(24), R(4), 'suit_main', 'legs', cap0=False, cap1=False)
        capsule(hems, hem + (0, 0, 0.012), hem - (0, 0, 0.018), 0.0665 * LE, 0.0665 * LE, S(24), R(2), 'suit_trim', 'legs',
                cap0=False, cap1=False, mid=1)
        kp = np.array([knee[0], -0.0625 * LM, knee[2] + 0.006])
        pillbox(pads, kp, (0.050, 0.042, 0.0105), S(20), 'suit_dark', 'legs', axis_dir=(0, -1, 0), front=(0, 0, 1), p=4.0)
        rim = [kp + np.array([0.040 * math.cos(a), -0.0102, 0.046 * math.sin(a)]) for a in np.linspace(0, 2 * math.pi, 17)]
        path_tube(pads, rim, 0.0038, S(8), 'suit_accent', 'legs', cap=False)
        path_tube(pads, [kp + (-0.036, -0.0122, 0), kp + (0.036, -0.0122, 0)], 0.0026, S(6), 'metal', 'legs')
        pillbox(pockets, (s * (0.1555 + dx_leg + 0.0705 * (LH - 1.0)), -0.01, 0.285), (0.042, 0.012, 0.0085), S(12), 'suit_accent', 'legs',
                axis_dir=(s, 0, 0), front=(0, 0, 1))
        pillbox(pockets, (s * (0.1600 + dx_leg + 0.0705 * (LH - 1.0)), -0.01, 0.300), (0.036, 0.0055, 0.0035), S(8), 'suit_main', 'legs',
                axis_dir=(s, 0, 0), front=(0, 0, 1), p=3.0)
    return out


def build_boots(b):
    out = Parts('shoes_01_cosmonaut_boots', b.band)
    sh = out.main
    S, R = b.seg, b.rings
    soles, treads, buckles = out.d('soles', 1), out.d('treads'), out.d('buckles')
    for s in (1, -1):
        x = (rigspec.LEG_X + 0.005) * s
        capsule(sh, (x, 0, 0.165), (x, 0, 0.070), 0.0615, 0.062, S(24), R(2), 'boot_main', 'boot', cap0=False, cap1=False, mid=1)
        capsule(sh, (x, 0, 0.158), (x, 0, 0.188), 0.0650, 0.0650, S(24), R(2), 'boot_trim', 'boot', cap0=False, cap1=False, mid=1)
        st = [((x, 0.102, 0.058), 0, 0), ((x, 0.094, 0.060), 0.046, 0.046), ((x, 0.055, 0.066), 0.062, 0.062),
              ((x, -0.02, 0.060), 0.066, 0.052), ((x, -0.09, 0.050), 0.068, 0.044),
              ((x, -0.15, 0.042), 0.060, 0.036), ((x, -0.20, 0.036), 0.036, 0.026), ((x, -0.212, 0.034), 0, 0)]
        if b.level == 0 and not LEGACY_BOOT:
            # lod2: a blunt, flat-soled block with the lod1 footprint (no cone tips). Square sections (half side w)
            # turned 45 degrees, so each ring is a flat-soled box; r = w / cos 45.
            w = [0.0388, 0.0600, 0.0640, 0.0446]
            ys = [0.098, 0.060, -0.050, -0.208]
            st = [((x, y, v), v * 1.4142, v * 1.4142) for y, v in zip(ys, w)]
            st = [(st[0][0], 0, 0)] + st + [(st[-1][0], 0, 0)]  # poles on the end rings: flat fans, no cap islands
            boot_front, boot_p = (0.7071, 0, 0.7071), 4.0
        else:
            boot_front, boot_p = (1, 0, 0), 2.4
        stations_loft(sh, st, S(28), 'boot_main', 'boot', front=boot_front, p=boot_p)
        sole = [((x, 0.104, 0.014), 0, 0), ((x, 0.097, 0.014), 0.049, 0.014), ((x, 0.055, 0.014), 0.067, 0.014),
                ((x, -0.02, 0.014), 0.072, 0.014), ((x, -0.09, 0.014), 0.074, 0.014),
                ((x, -0.15, 0.014), 0.066, 0.014), ((x, -0.205, 0.014), 0.040, 0.014), ((x, -0.218, 0.014), 0, 0)]
        stations_loft(soles, sole, S(28), 'rubber', 'boot', front=(1, 0, 0), p=3.0)
        mid = [((x, 0.098, 0.032), 0, 0), ((x, 0.092, 0.032), 0.050, 0.005), ((x, 0.055, 0.032), 0.0685, 0.005),
               ((x, -0.02, 0.032), 0.0735, 0.005), ((x, -0.09, 0.032), 0.0755, 0.005),
               ((x, -0.15, 0.032), 0.0675, 0.005), ((x, -0.205, 0.032), 0.041, 0.005), ((x, -0.214, 0.032), 0, 0)]
        stations_loft(soles, mid, S(28), 'boot_trim', 'boot', front=(1, 0, 0), p=3.0)
        for i in range(6):
            ty = 0.075 - i * 0.05
            pillbox(treads, (x, ty, 0.004), (0.058 - 0.004 * abs(i - 2), 0.012, 0.0045), S(8), 'rubber', 'boot',
                    axis_dir=(0, 0, 1), front=(1, 0, 0), p=3.0)
        pillbox(buckles, (x, -0.075, 0.094), (0.032, 0.062, 0.008), S(12), 'metal', 'boot', axis_dir=(0, 0, 1),
                front=(0, -1, 0), p=3.0)
        pillbox(buckles, (x, -0.001, 0.178), (0.028, 0.012, 0.012), S(12), 'metal', 'boot', axis_dir=(0, -1, 0),
                front=(0, 0, 1), p=3.0)
    return out


# ---- dome -------------------------------------------------------------------------------------

def dome_radius(z):
    """Outer radius of the dome glass at height z (for the hair clearance)."""
    dz = (np.asarray(z) - DOME_C) / DOME_RZ
    return DOME_RXY * np.sqrt(np.clip(1.0 - dz * dz, 0.0, 1.0))


def build_dome(b):
    out = Parts('headwear_01_cosmonaut_dome', b.band)
    sh = out.main
    seg, rings = b.pick(64, 44, 16, 12), b.pick(20, 13, 5, 4)
    phi0 = math.degrees(math.asin((DOME_BASE_Z - DOME_C) / DOME_RZ))
    ellipsoid(sh, (0, 0, DOME_C), (DOME_RXY, DOME_RXY, DOME_RZ), seg, rings, 'glass', 'rigid_head', phi=(phi0, 90.0))
    rim = out.d('rim', 0)
    rs = b.pick(64, 44, 16, 8)
    stations_loft(rim, [((0, 0, RIM_Z0), RIM_R - 0.004, RIM_R - 0.004), ((0, 0, RIM_Z0 + 0.004), RIM_R, RIM_R),
                        ((0, 0, RIM_Z1 - 0.004), RIM_R, RIM_R), ((0, 0, RIM_Z1), RIM_R - 0.004, RIM_R - 0.004)],
                  rs, 'suit_trim', 'rigid_head', cap_start=False, cap_end=False)
    for z in (RIM_Z0 - 0.003, RIM_Z1 + 0.003):
        stations_loft(rim, [((0, 0, z - 0.004), RIM_R - 0.003, RIM_R - 0.003), ((0, 0, z + 0.004), RIM_R + 0.003, RIM_R + 0.003)],
                      rs, 'metal', 'rigid_head', cap_start=False, cap_end=False)
    S, R = b.seg, b.rings
    lamps = out.d('lamps')
    for s in (1, -1):
        ellipsoid(lamps, (0.183 * s, -0.03, 0.797), (0.012, 0.018, 0.012), S(10), R(5), 'light_cyan', 'rigid_head')
    conns = out.d('connectors')
    for s in (1, -1):
        capsule(conns, (0.085 * s, -0.166, 0.797), (0.105 * s, -0.196, 0.797), 0.014, 0.014, S(12), R(3), 'metal',
                'rigid_head', front=(0, 0, 1), mid=1)
    return out


# ---- backpack ---------------------------------------------------------------------------------

def build_backpack(b):
    out = Parts('back_01_cosmonaut_backpack', b.band)
    sh = out.main
    S, R = b.seg, b.rings
    pillbox(sh, (0, 0.178, 0.565), (0.058, 0.110, 0.140), S(24), 'pack_main', 'pack', p=4.0, axis_dir=(0, 0, 1),
            front=(0, 1, 0), round_scale=(0.80, 0.95))
    pillbox(sh, (0, 0.126, 0.565), (0.050, 0.095, 0.010), S(20), 'pack_trim', 'pack', p=4.0, axis_dir=(0, 1, 0),
            front=(0, 0, 1))
    valves, straps, antenna = out.d('valves', 1), out.d('straps'), out.d('antenna')
    rs = bodies.torso_ratio(0.69)  # the straps follow the shoulders, the pack itself is shared
    for s in (1, -1):
        capsule(sh, (0.072 * s, 0.262, 0.44), (0.072 * s, 0.262, 0.64), 0.036, 0.036, S(20), R(4), 'pack_trim', 'pack',
                mid=2, front=(0, 1, 0))
        capsule(valves, (0.072 * s, 0.262, 0.66), (0.072 * s, 0.262, 0.690), 0.013, 0.013, S(12), R(3), 'boot_trim',
                'pack', mid=1, front=(0, 1, 0))
        ellipsoid(valves, (0.072 * s, 0.262, 0.698), (0.024, 0.006, 0.024), S(16), R(4), 'pack_accent', 'pack')
        strap = [(0.105 * rs * s, 0.10, 0.680), (0.107 * rs * s, 0.07, 0.740), (0.106 * rs * s, 0.0, 0.757), (0.105 * rs * s, -0.06, 0.738),
                 (0.105 * rs * s, -0.112, 0.690), (0.105 * rs * s, -0.128, 0.640)]
        path_tube(straps, strap, 0.016, S(10), 'pack_trim', 'pack', flat=0.32, front=(1, 0, 0))
        pillbox(straps, (0.105 * rs * s, -0.130, 0.636), (0.018, 0.014, 0.0055), S(10), 'metal', 'pack', axis_dir=(0, -1, 0),
                front=(0, 0, 1), p=3.0)
    # short antenna on the top corner of the pack, well below and behind the dome silhouette
    path_tube(antenna, [(0.105 * rs, 0.225, 0.700), (0.105 * rs, 0.225, 0.745), (0.105 * rs, 0.225, 0.790)], 0.0095, S(8), 'metal',
              'antenna')
    ellipsoid(antenna, (0.105 * rs, 0.225, 0.800), (0.016, 0.016, 0.016), S(12), R(6), 'light_red', 'antenna')
    pk = bodies.spec()['pack_x']  # the pack and its valves are narrower on a narrower body
    if pk != 1.0:
        for shape in (sh, valves):
            shape.verts = [v * np.array([pk, 1.0, 1.0]) for v in shape.verts]
    return out


# ---- hair -------------------------------------------------------------------------------------

def hair_cut(front):
    """Lowest kept height (in head radii) for a direction: `front` is +1 at the face, -1 at the nape. The back and
    sides reach down to the dome rim so no bare skin shows under the hair."""
    return float(np.interp(front, [-1.0, -0.6, -0.3, -0.1, 0.0, 0.6, 1.0],
                           [-0.93, -0.90, -0.78, -0.40, -0.10, 0.22, 0.44]))


# (elevation in degrees, azimuth from the face in degrees) rows of locks over the back and sides
LOCK_ROWS = (58.0, 35.0, 12.0, -11.0, -36.0)
LOD0_LOCK_ROWS = 3  # lod0 keeps the first three rows
LOD0_SINK = 0.010  # and the lowest kept row (12 degrees) sits this much deeper in the cap (metres), so it hugs the head
LOCK_SECTOR = (75.0, 285.0)


def lock_dir(elev, theta):
    e, t = math.radians(elev), math.radians(theta)
    return np.array([math.cos(e) * math.sin(t), -math.cos(e) * math.cos(t), math.sin(e)])


def lock_rows(b):
    """Directions of the back and side locks, row by row (lower rows outermost, like overlapping shingles)."""
    gap = b.pick(0.050, 0.085, 0.30, 0.0)
    rows = []
    if gap == 0.0:
        return rows
    for r, elev in enumerate(LOCK_ROWS):
        if b.level == 1 and r not in (1, 3):
            continue
        if b.level == 2 and r >= LOD0_LOCK_ROWS and not LEGACY_LOCKS:
            continue  # lod0: the two lowest rows (-11 and -36 degrees) hung 26..36 mm off the head as dark shards (V6)
        span = math.radians(LOCK_SECTOR[1] - LOCK_SECTOR[0])
        n = max(2, round(span * HAIR_R[0] * math.cos(math.radians(elev)) / gap))
        thetas = [LOCK_SECTOR[0] + (LOCK_SECTOR[1] - LOCK_SECTOR[0]) * (k + 0.5 * (r % 2) + 0.25) / n
                  + 2.0 * math.sin(12.9898 * k + 78.233 * r) for k in range(n)]
        rows.append((r, [lock_dir(elev + 2.5 * math.sin(4.1 * k + 9.7 * r), th) for k, th in enumerate(thetas)
                         if th < LOCK_SECTOR[1] - 1.0]))
    return rows


def hair_point(i):
    """Low-discrepancy direction on the upper hair cap (unit vector)."""
    ang = i * 2.399963
    h = 0.15 + 0.80 * ((i * 0.618034) % 1.0)
    ct = math.sqrt(max(1 - h * h, 0.0))
    return np.array([ct * math.cos(ang), ct * math.sin(ang), h])


def card_ok(d):
    """Cards stay off the face: none over the forehead, the temples or in front of the ears."""
    return not (d[1] < -0.10 and d[2] < 0.85) and not (abs(d[0]) > 0.6 and d[2] < 0.55)


def flyaway_ok(d):
    """Flyaways only on the outer outline: the upper sides, the back and the crown, never toward the face."""
    return d[2] > 0.45 and d[1] > -0.2 and (abs(d[0]) > 0.6 or d[1] > 0.25 or d[2] > 0.9)


def pick_dirs(n, seed, ok):
    found, i = [], 0
    while len(found) < n and i < 6000:
        d = hair_point(i + 1000 * seed)
        i += 1
        if ok(d):
            found.append(d)
    return found


LEGACY_UNIFORM = False  # True builds every back/side lock at the same size and angle (round 3): the lock spread gate's control
WHORL = np.array([0.0, 0.45, 0.89])  # crown whorl: the back and side locks fan out from here


def jitter(r, k):
    """Deterministic per-lock factors: length +-25 %, width +-20 %, yaw +-12 degrees (each in [-1, 1] times its bound)."""
    if LEGACY_UNIFORM:
        return 1.0, 1.0, 0.0
    h = [math.sin(12.9898 * k + 78.233 * r + 3.7 * j) for j in range(3)]
    return 1.0 + 0.25 * h[0], 1.0 + 0.20 * h[1], 12.0 * h[2]


def lock(shape, b, d, size, mat='hair', push=0.0, jit=None):
    """A rounded lock on the hair shell in direction `d`, hanging down; jit = (length, width, yaw) jitter."""
    pos = HAIR_C + d * HAIR_R
    normal = shapes.unit(d / HAIR_R)
    down = shapes.unit(np.array([0.0, 0.0, -1.0]) - normal * (-normal[2]))
    if jit:
        size = (size[0] * jit[1], size[1], size[2] * jit[0])
        # swirl: turn the hanging direction away from the whorl by up to 20 degrees, plus the jitter yaw
        swirl = 20.0 * float(np.clip(2.5 * (d[0] - WHORL[0]), -1.0, 1.0)) * float(d[1] > -0.2)
        ang = math.radians(jit[2] + swirl)
        down = shapes.unit(down * math.cos(ang) + np.cross(normal, down) * math.sin(ang))
    side = shapes.unit(np.cross(normal, down))
    ellipsoid(shape, pos + normal * (0.004 + push), size, b.seg(8), b.rings(4), mat, 'hair', axes=np.array([side, normal, down]),
              share=('lock', (0.10, 0.14)))  # every lock paints the same small island


def clamp_to_dome(shape):
    pts = shape.points().copy()
    r = np.hypot(pts[:, 0], pts[:, 1])
    limit = dome_radius(pts[:, 2]) - HAIR_DOME_CLEAR
    scale = np.where(r > limit, limit / np.maximum(r, 1e-9), 1.0)
    pts[:, 0] *= scale
    pts[:, 1] *= scale
    pts[:, 2] = np.minimum(pts[:, 2], DOME_C + DOME_RZ - 0.002)  # nothing rises above the dome shell apex (1.262 m)
    shape.set_points(pts)


def build_hair_cap(out, b, cropped):
    sh = out.main
    S, R = b.seg, b.rings
    t = Shape()
    k = 0.985 if cropped else 1.0
    lo = -80.0
    ellipsoid(t, HAIR_C, HAIR_R * k, b.pick(36, 20, 8, 8), b.pick(22, 9, 5, 3), 'hair', 'hair', phi=(lo, 90.0))
    # the lower boundary is geometry: every ring is remapped so the open edge lands exactly on the hairline
    u = (t.points() - HAIR_C) / (HAIR_R * k)
    elev = np.degrees(np.arcsin(np.clip(u[:, 2], -1, 1)))
    front = -u[:, 1] / np.maximum(np.hypot(u[:, 0], u[:, 1]), 1e-9)
    if b.level == 0 and not LEGACY_HAIRCAP:
        front_cut = np.where(front < 0.05, front - 0.3, front)  # 8 facets: the side hairline chord sags, so start lower
    else:
        front_cut = front
    cut = (HEAD_C[2] + np.array([hair_cut(f) for f in front_cut]) * HEAD_R[2] - HAIR_C[2]) / (HAIR_R[2] * k)
    cut_e = np.degrees(np.arcsin(np.clip(cut, -1, 1)))
    new_e = np.radians(cut_e + (90.0 - cut_e) * (elev - lo) / (90.0 - lo))
    rxy = np.hypot(u[:, 0], u[:, 1])
    scale = np.cos(new_e) / np.maximum(np.cos(np.radians(elev)), 1e-9)
    pts = np.stack([u[:, 0] * scale, u[:, 1] * scale, np.sin(new_e)], axis=1)
    pts[rxy < 1e-6] = u[rxy < 1e-6]
    if b.level <= 1 and not LEGACY_HAIRCAP:
        # an 8-sided shell's facets sit inside its corner radius; widen the corners so the facets stay outside the skull
        pts[:, :2] /= math.cos(math.pi / 8)
        pts[:, :2] *= b.pick(1, 1, 1 if LEGACY_CAP1A else 1.08, 1.13)
        pts[:, :2] *= 1.0 + b.pick(0, 0, 0.16, 0.6) * np.clip(-pts[:, 2] / 0.6, 0.0, 1.0)[:, None]  # and the long lower chords: bulge the lower rings
    t.set_points(head_deform(HAIR_C + pts * HAIR_R * k))
    sh.merge(t)
    if cropped:
        for d in pick_dirs(b.pick(10, 6, 3, 0), 0, lambda d: True):
            lock(sh, b, d, (0.022, 0.0085, 0.034))
        return
    for r, dirs in lock_rows(b):
        for k, d in enumerate(dirs):
            sink = LOD0_SINK if (b.level == 2 and r == LOD0_LOCK_ROWS - 1 and not LEGACY_LOCKS) else 0.0
            lock(sh, b, d, (0.024, 0.0085, 0.046), push=0.003 * r - sink, jit=jitter(r, k))
    # the fringe: a scalloped row of rounded locks just above the hairline, like the locks of the crown
    count = b.pick(11, 7, 4, 0)
    for i in range(count):
        theta = math.radians(-72.0 + 144.0 * i / max(count - 1, 1))
        cut = hair_cut(math.cos(theta)) + 0.12 + (0.025 if i % 2 else 0.0)
        phi = math.asin(min(cut, 0.97))
        d = np.array([math.cos(phi) * math.sin(theta), -math.cos(phi) * math.cos(theta), math.sin(phi)])
        lock(sh, b, d, (0.021, 0.0085, 0.031 - 0.003 * (i % 2)))


def hair_cards(target, b, dirs, length, width, seed, reach):
    rng = np.random.default_rng(seed)
    seg_v = 3 if b.level >= 2 else 1
    for i, d in enumerate(dirs):
        pos = HAIR_C + d * HAIR_R * 1.02
        normal = shapes.unit(d / HAIR_R)
        down = shapes.unit(np.array([0.0, 0.0, -1.0]) - normal * (-normal[2]))
        tip = pos + (normal * reach + down * (1 - reach)) * length * (0.8 + 0.4 * rng.random())
        card(target, pos, tip, width, 0.006 * (1 if i % 2 else -1), seg_v, 'hair_card', 'hair',
             ('card', (width, length * 1.2)))


def root_cards(cards, shell):
    """Translate each card (connected piece) so that its vertex nearest the hair shell lies on the shell surface."""
    from lib import card_gate as cg
    pts = cards.points().copy()
    samples = cg.surface_samples(shell.points(), shell.faces)
    for comp in cg.components(len(pts), cards.faces):
        d = np.linalg.norm(pts[comp][:, None, :] - samples[None, :, :], axis=2)
        i, j = np.unravel_index(np.argmin(d), d.shape)
        pts[comp] += samples[j] - pts[comp][i]
    cards.set_points(pts)


def snap_roots(cards, shell):
    """Move both root vertices of every card onto the hair shell; the offset fades to zero towards the tip.
    The root pair is the one the card's own UVs give (the end row with the lowest v); the recorded pair is only
    cross-checked by the card gate (LEGACY_SNAP_RECORD moves the recorded pair instead, the d2872cb behaviour)."""
    from lib import card_gate as cg
    pts = cards.points().copy()
    samples = cg.surface_samples(shell.points(), shell.faces)
    comps = cg.components(len(pts), cards.faces)
    if LEGACY_SNAP_RECORD:
        pairs = []
        for comp in comps:
            members = set(int(c) for c in comp)
            found = [(i, j) for i, j in cards.roots if i in members and j in members]
            pairs.append(found[0] if len(found) == 1 else None)
    else:
        pairs = [r for r, _t in cg.ends(cards.faces, cards.uvs)]
        assert all(set(p) <= set(int(c) for c in comp) for p, comp in zip(pairs, comps)), 'the UV roots and the card pieces disagree'
    for comp, pair in zip(comps, pairs):
        if pair is None:
            continue
        i, j = pair
        offs = []
        for r in (i, j):
            offs.append(samples[np.argmin(np.linalg.norm(samples - pts[r], axis=1))] - pts[r])
        mid = (pts[i] + pts[j]) / 2
        reach = max(np.linalg.norm(pts[comp] - mid, axis=1).max(), 1e-9)
        edge = pts[j] - pts[i]
        new = pts.copy()
        for v in comp:
            s = float(np.clip(np.dot(pts[v] - pts[i], edge) / max(np.dot(edge, edge), 1e-12), 0.0, 1.0))
            w = max(0.0, 1.0 - np.linalg.norm(pts[v] - (pts[i] + edge * s)) / reach)
            new[v] = pts[v] + ((1 - s) * offs[0] + s * offs[1]) * w
        pts = new
    cards.set_points(pts)


def shorten_lower(cards, k):
    """lod0 only: pull the tip of every card rooted at or below LOWER_ROOT_Z_MAX towards its root by scaling the part of
    each vertex offset that runs along the card (root to tip); the root edge does not move."""
    from lib import card_gate as cg
    pts = cards.points().copy()
    comps = cg.components(len(pts), cards.faces)
    for comp, (root, tip) in zip(comps, cg.ends(cards.faces, cards.uvs)):
        rmid = pts[list(root)].mean(axis=0)
        if rmid[2] > cg.LOWER_ROOT_Z_MAX:
            continue
        axis = shapes.unit(pts[list(tip)].mean(axis=0) - rmid)
        for v in comp:
            if v in root:
                continue
            along = float(np.dot(pts[v] - rmid, axis))
            pts[v] -= axis * along * (1.0 - k)
    cards.set_points(pts)


def build_hair(b):
    out = Parts('hair_03_short', b.band)
    build_hair_cap(out, b, cropped=False)
    clamp_to_dome(out.main)
    hair_cards(out.d('cards', 0), b, pick_dirs(b.pick(44, 6, 6, 2), 1, card_ok), 0.075, 0.040, 1, 0.45)
    hair_cards(out.d('flyaways'), b, pick_dirs(b.pick(18, 4, 0, 0), 2, flyaway_ok), 0.085, 0.014, 2, 0.95)
    for shape in out.det.values():
        if PROBE_TIP_ROOTS:
            from lib import card_gate as cg
            shape.roots = [t for _r, t in cg.ends(shape.faces, shape.uvs)]  # the liar probe: tips recorded as roots
        if b.level >= 2 and not LEGACY_CARDS:
            root_cards(shape, out.main)
        clamp_to_dome(shape)
        if b.level >= 2 and not LEGACY_CARDS and not LEGACY_ROOTS:
            snap_roots(shape, out.main)
            clamp_to_dome(shape)
        if b.level == 2 and shape is out.det['cards'] and not LEGACY_LOWER:
            shorten_lower(shape, LOWER_SCALE)
    clamp_to_dome(out.main)  # the cards baked into the main mesh at the coarse bands
    return out


def build_hair_cropped(b):
    out = Parts('hair_03_short_cropped', b.band)
    build_hair_cap(out, b, cropped=True)
    clamp_to_dome(out.main)
    return out


BUILDERS = {
    'body': build_body,
    'top_01_cosmonaut_suit': build_suit_top,
    'bottom_01_cosmonaut_suit': build_suit_bottom,
    'shoes_01_cosmonaut_boots': build_boots,
    'headwear_01_cosmonaut_dome': build_dome,
    'back_01_cosmonaut_backpack': build_backpack,
    'hair_03_short': build_hair,
    'hair_03_short_cropped': build_hair_cropped,
}


def build_parts(band, nodes=NODES):
    b = Builder(band)
    parts = {}
    for node in nodes:
        out = BUILDERS[node](b)
        if LEVEL[band] >= 2:
            for name in DETAILS[node]:
                assert name in out.det and out.det[name].faces, f'{node}__{name} is empty at {band}'
        parts[node] = out
    return parts


# ---- atlas: layout, maps, materials ------------------------------------------------------------

class Assets:
    def __init__(self, layout, paths, materials_json):
        self.layout, self.paths, self.materials_json = layout, paths, materials_json
        self.mats = {}


_ASSETS = None


def key_of(node):
    return lambda label: f'{node}|{label}'


def face_features(base, layout, parts, legacy=False):
    """Paint the face (eyes, brows, mouth, cheeks, nose) into the head island, so lod1 and lod2 show it.

    Strokes (brows, mouth) are placed by barycentric lookup in the lodH head triangles, so they do not snap to the
    coarse head vertices. legacy=True reproduces the round-3 nearest-vertex dots (the face gate's negative control)."""
    body = parts['body']
    label = body.marks['head']
    key = f'body|{label}'
    pts = body.main.points()
    vuv = {}
    tris = []
    for f, uv, lab in zip(body.main.faces, body.main.uvs, body.main.labels):
        if lab == label:
            for vi, c in zip(f, uv):
                vuv.setdefault(vi, c)
            for k in range(1, len(f) - 1):
                t = (f[0], f[k], f[k + 1])
                if pts[list(t)][:, 1].max() < -0.02:
                    tris.append(t)
    idx = np.array(sorted(vuv))
    front = idx[pts[idx][:, 1] < -0.05]
    size = atlas.PAGES['atlas']
    dens = atlas.DENSITY['atlas']

    def uv_at(x, z):
        for t in tris:
            a, b, c = pts[t[0]], pts[t[1]], pts[t[2]]
            m = np.array([[a[0] - c[0], b[0] - c[0]], [a[2] - c[2], b[2] - c[2]]])
            if abs(np.linalg.det(m)) < 1e-12:
                continue
            l1, l2 = np.linalg.solve(m, [x - c[0], z - c[2]])
            l3 = 1.0 - l1 - l2
            if min(l1, l2, l3) >= -1e-9:
                return l1 * np.array(vuv[t[0]]) + l2 * np.array(vuv[t[1]]) + l3 * np.array(vuv[t[2]])
        return None

    def dot(x, z, r, colour, alpha=1.0, soft=None):
        uv = None if legacy else uv_at(x, z)
        if uv is None:
            target = np.array([x, head_surface_y(x, z), z])
            uv = vuv[front[np.argmin(np.linalg.norm(pts[front] - target, axis=1))]]
        u, v = layout.map_uv(key, uv)
        atlas.paint_dot(base, u * size, (1.0 - v) * size, r * dens, colour, alpha, soft * dens if soft else None)

    def stroke(path, r, colour, alpha=1.0):
        path = np.asarray(path, float)
        for a, b in zip(path[:-1], path[1:]):
            for t in np.linspace(0.0, 1.0, max(2, int(np.linalg.norm(b - a) / (r * 0.35)))):
                x, z = a + (b - a) * t
                dot(x, z, r, colour, alpha)

    hair, lip = atlas.rgb(atlas.CLASSES['hair'][0]), atlas.rgb(atlas.CLASSES['lip'][0])
    for s in (1, -1):
        x = EYE_X * s
        dot(x, 0.928, 0.026, atlas.rgb('#8a5a48'), 0.30, soft=0.024)  # baked soft AO under the lower lid
        dot(x, 0.975, 0.0165, atlas.rgb(atlas.CLASSES['iris'][0]))
        dot(x, 0.975, 0.0095, atlas.rgb(atlas.CLASSES['pupil'][0]))
        dot(x + 0.006, 0.982, 0.0045, atlas.rgb('#ffffff'))
        if legacy:
            dot(x, 1.046, 0.014, hair, 0.9)
        else:
            stroke([(p[0], p[2]) for p in brow_path(s)], BROW_R, hair, 0.95)
        dot(x + 0.026 * s, 0.925, 0.024, atlas.rgb('#e58f7f'), 0.35, soft=0.020)
    if legacy:
        for i in range(7):
            xm = (i - 3) * 0.0115
            dot(xm, 0.905 + 0.016 * (xm / 0.0345) ** 2, 0.0045, lip)
        dot(0.0, 0.945, 0.012, atlas.rgb('#d49b78'), 0.5)
    else:
        stroke([((i - 3) * 0.0115, 0.905 + 0.016 * ((i - 3) * 0.0115 / 0.0345) ** 2) for i in range(7)], 0.0055, lip)
        dot(0.0, 0.942, 0.019, atlas.rgb('#c98a66'), 0.75, soft=0.012)  # nose tint


def island_quality(shape):
    """Per island: sqrt(UV area in metres / surface area), below 1 where the surface is stretched over the island."""
    pts = shape.points()
    area, uv_area = {}, {}
    for face, uvs, label in zip(shape.faces, shape.uvs, shape.labels):
        for k in range(1, len(face) - 1):
            a, b, c = (pts[face[0]], pts[face[k]], pts[face[k + 1]])
            area[label] = area.get(label, 0.0) + 0.5 * float(np.linalg.norm(np.cross(b - a, c - a)))
            (u0, v0), (u1, v1), (u2, v2) = uvs[0], uvs[k], uvs[k + 1]
            uv_area[label] = uv_area.get(label, 0.0) + 0.5 * abs((u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0))
    quality = {}
    for label, isl in shape.islands.items():
        if area.get(label, 0.0) > 0 and uv_area.get(label, 0.0) > 0:
            quality[label] = math.sqrt(uv_area[label] * isl['w'] * isl['h'] / area[label])
    return quality


def prepare(out_dir):
    """Build lodH, pack every island, paint the three pages and write them; cached for the process."""
    global _ASSETS
    if _ASSETS is not None:
        return _ASSETS
    previous = rigspec.use_body('male')  # the one atlas of both bodies is laid out and painted from the male lodH
    parts = build_parts('lodH')
    rigspec.use_body(previous)
    islands = {}
    for node, out in parts.items():
        for shape in [out.main, *out.det.values()]:
            quality = island_quality(shape)
            for label, isl in shape.islands.items():
                # An island whose surface is larger than its UV footprint is scaled up so every island reaches the density.
                need = atlas.MIN_DENSITY.get(atlas.page_of(isl['mat']), 0.0) / atlas.DENSITY[atlas.page_of(isl['mat'])]
                key = f'{node}|{label}'
                if key in islands and shape.name.endswith('eyelids'):
                    continue  # the lids share the head island and must not re-scale it
                islands[key] = dict(isl, scale=max(1.0, need / quality.get(label, 1.0)))
    layout = atlas.Layout.pack(islands)
    faces = {}

    def painted(base):
        faces['pre'] = base.copy()
        face_features(base, layout, parts)
        faces['now'] = base.copy()

    pages = {
        'atlas': atlas.paint_atlas(layout, islands, post=painted),
        'hair': atlas.paint_hair(layout, islands),
        'glass': atlas.paint_glass(layout, islands),
    }
    materials_json = atlas.write_maps(out_dir, pages)
    paths = {page: {slot: Path(out_dir) / rel for slot, rel in materials_json['materials'][PAGE_MATERIAL[page]].items()
                    if slot != 'tinted'} for page in pages}
    _ASSETS = Assets(layout, paths, materials_json)
    _ASSETS.faces = faces
    _ASSETS.pages = pages
    return _ASSETS


def make_real_materials(assets):
    """The three materials of the pack, fed by the painted pages (the optimiser binds the same PNGs)."""
    if assets.mats:
        return assets.mats

    def image(path, srgb):
        im = bpy.data.images.load(str(path))
        im.colorspace_settings.name = 'sRGB' if srgb else 'Non-Color'
        return im

    for page, name in PAGE_MATERIAL.items():
        m = bpy.data.materials.new(name)
        m.use_nodes = True
        nt = m.node_tree
        bsdf = nt.nodes['Principled BSDF']
        files = assets.paths[page]
        base = nt.nodes.new('ShaderNodeTexImage')
        base.image = image(files['baseColor'], True)
        nt.links.new(base.outputs['Color'], bsdf.inputs['Base Color'])
        nrm = nt.nodes.new('ShaderNodeTexImage')
        nrm.image = image(files['normal'], False)
        nmap = nt.nodes.new('ShaderNodeNormalMap')
        nt.links.new(nrm.outputs['Color'], nmap.inputs['Color'])
        nt.links.new(nmap.outputs['Normal'], bsdf.inputs['Normal'])
        orm = nt.nodes.new('ShaderNodeTexImage')
        orm.image = image(files['orm'], False)
        sep = nt.nodes.new('ShaderNodeSeparateColor')
        nt.links.new(orm.outputs['Color'], sep.inputs['Color'])
        nt.links.new(sep.outputs['Green'], bsdf.inputs['Roughness'])
        nt.links.new(sep.outputs['Blue'], bsdf.inputs['Metallic'])
        if page == 'hair':
            rnd = nt.nodes.new('ShaderNodeMath')
            rnd.operation = 'ROUND'
            nt.links.new(base.outputs['Alpha'], rnd.inputs[0])
            nt.links.new(rnd.outputs['Value'], bsdf.inputs['Alpha'])
            m.use_backface_culling = False
        elif page == 'glass':
            nt.links.new(base.outputs['Alpha'], bsdf.inputs['Alpha'])
            m.blend_method = 'BLEND'
            m.use_backface_culling = False
        assets.mats[page] = m
    return assets.mats


# ---- objects ------------------------------------------------------------------------------------

def skin_shape(shape, band):
    """Weights per vertex by tag; joints a band drops hand their weight to the remap target."""
    rules = skin_rules()
    pts = shape.points()
    tags = np.array([t if t is not None else 'torso' for t in shape.vtags], dtype=object)
    weights = [None] * len(pts)
    remap = rigspec.remap_for(band)
    for tag in sorted(set(tags)):
        idx = np.nonzero(tags == tag)[0]
        if '@' in tag:  # a lid patch vertex that follows its lid joint only partly; the rest stays on the head
            base, share = tag.split('@')
            for i in idx:
                weights[i] = {rules[base][0][0]: float(share), 'j05_head': 1.0 - float(share)}
            continue
        allowed, prefer = rules[tag]
        if len(allowed) == 1:
            for i in idx:
                weights[i] = {allowed[0]: 1.0}
            continue
        w = rigspec.skin_points(pts[idx], allowed, prefer=prefer)
        for i, d in zip(idx, w):
            weights[i] = d
    return [rigspec.apply_remap(w, remap) for w in weights]


def make_object(name, shape, node, band, arm_obj, assets, parent, joint_names, region_slots):
    mats = make_real_materials(assets)
    if region_slots:
        material_list = [mats['atlas']] * len(REGIONS)  # seven slots, one material: one glTF primitive per region
        slots = [REGIONS.index(t) for t in shape.tags]
    else:
        used = [p for p in ('atlas', 'hair', 'glass') if p in {atlas.page_of(m) for m in shape.mats}]
        material_list = [mats[p] for p in used]
        slots = [used.index(atlas.page_of(m)) for m in shape.mats]
    mesh = shapes.to_blender(bpy, name, shape, material_list, slots, assets.layout.corner_uvs(shape, key_of(node)))
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    for j in joint_names:
        obj.vertex_groups.new(name=j)
    groups = {g.name: g.index for g in obj.vertex_groups}
    for vi, w in enumerate(skin_shape(shape, band)):
        for joint, value in w.items():
            obj.vertex_groups[groups[joint]].add([vi], value, 'REPLACE')
    mod = obj.modifiers.new('Armature', 'ARMATURE')
    mod.object = arm_obj
    obj.parent = parent
    return obj


def empty(name, parent=None):
    obj = bpy.data.objects.new(name, None)
    bpy.context.scene.collection.objects.link(obj)
    obj.parent = parent
    return obj


def build_character(bands=('lodH', 'lod0'), assets=None, suffix='', location=(0, 0, 0), nodes=NODES, maps_dir=None,
                    body=None):
    """Create armature, Parts and every node in every band. Returns (armature, {band: [objects]}, stats).
    `body` ('male' or 'female') selects the body spec for this and every later build until another is chosen."""
    if body is not None:
        rigspec.use_body(body)
    rigspec.check_spec()
    assets = assets or prepare(maps_dir)
    arm = rigspec.build_armature(bpy, 'Armature' + suffix)
    arm.location = location
    parts_root = empty('Parts' + suffix)
    parts_root.location = location
    joint_names = rigspec.joint_names()
    objects = {band: [] for band in bands}
    stats = {}
    holders = {node: empty(node + suffix, parts_root) for node in nodes}
    for band in bands:
        built = build_parts(band, nodes)
        for node in nodes:
            out = built[node]
            objects[band].append(make_object(f'{node}_{band}{suffix}', out.main, node, band, arm, assets,
                                             holders[node], joint_names, region_slots=(node == 'body')))
            stats[(node, '', band)] = out.main.triangles()
            if LEVEL[band] >= 2:
                for name in DETAILS[node]:
                    det = out.det[name]
                    objects[band].append(make_object(f'{node}__{name}_{band}{suffix}', det, node, band, arm, assets,
                                                     holders[node], joint_names, region_slots=False))
                    stats[(node, name, band)] = det.triangles()
    return arm, objects, stats


def hand_metrics(top, side):
    """Turntable metrics of one hand (side +1 left, -1 right) from the suit top's 'hands' faces."""
    from lib import hand_gate as hg
    pts, tris, off = [], [], 0
    for name, sh in [('main', top.main)] + list(top.det.items()):
        if name not in ('main', 'fingers'):
            continue
        p, tg = sh.points(), np.array(sh.vtags)
        m = (tg == 'hands') & (p[:, 0] * side > 0)
        if not m.any():
            continue
        idx = np.cumsum(m) - 1
        tris += [tuple(int(idx[i]) + off for i in f) for f in sh.faces if all(m[i] for i in f)]
        off += int(m.sum())
        pts.append(p[m])
    wrist = rigspec.joint_positions()['j09_hand_l' if side == 1 else 'j13_hand_r'][0]
    return hg.hand_metrics(np.vstack(pts), tris, wrist, arm_dir(side))


def body_scene(band, assets, moved=None):
    """Triangles of the body, of every other mesh the runtime draws opaque (by page and alpha, the same filter as the hair
    cover gate), and of those without sleeves and mitts. `moved` ('glass' or 'masked') is the liar probe: the sleeve and
    mitt faces (tags arms, hands) are moved onto the glass page or onto masked texels of the hair page."""
    from lib import body_gate as bg
    parts = build_parts(band, [n for n in NODES if n not in ('hair_03_short_cropped', 'headwear_01_cosmonaut_dome')])
    body = parts['body']
    body_tris = bg.fan(body.main.points(), body.main.faces)
    other, no_hands = [], []
    for node, out in parts.items():
        if node == 'body':
            continue
        for shape in [out.main, *out.det.values()]:
            pts = shape.points()
            keep_faces = [f for f, k in zip(shape.faces, occluder_mask(shape, node, assets, moved=moved)) if k]
            if keep_faces:
                other.append(bg.fan(pts, keep_faces))
            keep = [f for f, t, k in zip(shape.faces, shape.tags, occluder_mask(shape, node, assets)) if t not in ('hands', 'arms') and k]
            if keep:
                no_hands.append(bg.fan(pts, keep))
    return body_tris, np.vstack(other), np.vstack(no_hands)


def body_visibility_report(assets, bands=('lod1', 'lod2')):
    """No body pixel below the collar at lod2 front and 3/4 (lod1 is reported). Controls: without sleeves and mitts
    the body must show, the round-3 lod2 (sleeve open at the wrist, a small gap) must show body in both views, and
    sleeves and mitts moved onto the glass page or onto masked hair-page texels must show body (they are not opaque)."""
    from lib import body_gate as bg
    global LEGACY_WRIST
    bg.negative_controls()
    for band in bands:
        body_tris, other, no_hands = body_scene(band, assets)
        row = []
        for view in ('front', 'threeq'):
            n = bg.worst_body_pixels(body_tris, other, view)
            ctl = bg.worst_body_pixels(body_tris, no_hands, view)
            row.append(f'{view}={n} control_no_sleeves={ctl}')
            assert ctl > 0, f'body gate control found no body without sleeves or mitts at {band} {view}'
            assert band != 'lod2' or n == 0, f'{n} body pixels visible below the collar at lod2 {view}'
        print('BODY_GATE', band, ' '.join(row))
    if 'lod2' in bands:
        LEGACY_WRIST = True
        try:
            body_tris, other, _ = body_scene('lod2', assets)
        finally:
            LEGACY_WRIST = False
        old = {view: bg.worst_body_pixels(body_tris, other, view) for view in ('front', 'threeq')}
        print('BODY_GATE_CONTROL open_wrist lod2', ' '.join(f'{k}={v}' for k, v in old.items()), 'FAILS' if min(old.values()) > 0 else 'PASSES')
        assert min(old.values()) > 0, f'the open-wrist lod2 passes the body gate: {old}'
        for moved in ('glass', 'masked'):
            body_tris, other, _ = body_scene('lod2', assets, moved)
            liar = {view: bg.worst_body_pixels(body_tris, other, view) for view in ('front', 'threeq')}
            print(f'BODY_GATE_CONTROL sleeves and mitts on {moved} lod2', ' '.join(f'{k}={v}' for k, v in liar.items()), 'FAILS' if min(liar.values()) > 0 else 'PASSES')
            assert min(liar.values()) > 0, f'sleeves and mitts that are not drawn opaque ({moved}) pass the body gate: {liar}'


def occluder_mask(shape, node, assets, override=None, moved=None):
    """Per face: does the runtime draw it opaque? By the face's page and, on the alpha-tested hair page, by the painted
    page's alpha at the face's own corner UVs and centroid. `override` ('masked' or 'opaque') is the closure-2 probe:
    the hair shell's faces are moved onto the hair page with every UV in a fully masked (alpha 0) or fully opaque
    (alpha 255) texel of the painted page. `moved` ('glass' or 'masked') is the round-4 probe for the body gate: faces
    tagged arms or hands are moved onto the glass page or onto masked hair-page texels."""
    from lib import card_gate as cg
    from lib import hair_cover_gate as hc
    alpha = assets.pages['hair']['baseColor'][..., 3]
    corners = assets.layout.corner_uvs(shape, key_of(node))
    probe_uv = None
    if override or moved == 'masked':
        r, c = np.argwhere(alpha == (255 if override == 'opaque' else 0))[0]
        probe_uv = ((c + 0.5) / alpha.shape[1], 1.0 - (r + 0.5) / alpha.shape[0])
    pages, samples = [], []
    for mat, corner, tag in zip(shape.mats, corners, shape.tags):
        page, uv = atlas.page_of(mat), corner
        if override and node == 'hair_03_short' and mat != 'hair_card':
            page, uv = 'hair', [probe_uv] * len(corner)
        if moved and tag in ('arms', 'hands'):
            page, uv = ('glass', uv) if moved == 'glass' else ('hair', [probe_uv] * len(corner))
        pages.append(page)
        samples.append(cg.sample_page(alpha[..., None], uv, 0) if page == 'hair' else None)
    return hc.opaque_faces(pages, samples)


def hair_cover_report(assets, bands=ALL_BANDS):
    """No head skin visible through the hair from behind (region clipped at the planes, whole head skin as occluder, only
    faces the runtime draws opaque count as occluders); the bare head must have a region; the 1b471ef and 1a1d71c lod1/lod2
    hair caps and the masked-texel cap must fail the same test, the opaque-texel cap must pass."""
    from lib import hair_cover_gate as hc
    from lib import body_gate as bg
    global LEGACY_HAIRCAP, LEGACY_CAP1A
    hc.negative_controls()
    z_min = float(HEAD_C[2]) - 0.07  # above the scalloped nape hairline, where bare skin is legitimate

    def measure(band, override=None):
        parts = build_parts(band, [n for n in NODES if n not in ('hair_03_short_cropped', 'headwear_01_cosmonaut_dome')])
        body = parts['body']
        is_head = [t == 'head' for t in body.main.tags]
        head = [f for f, h in zip(body.main.faces, is_head) if h]
        rest_mask = occluder_mask(body.main, 'body', assets)
        rest = [f for f, h, o in zip(body.main.faces, is_head, rest_mask) if not h and o]
        cover = [bg.fan(body.main.points(), rest)]
        for n, o in parts.items():
            if n == 'body':
                continue
            for s in [o.main, *o.det.values()]:
                keep = occluder_mask(s, n, assets, override)
                cover.append(bg.fan(s.points(), [f for f, k in zip(s.faces, keep) if k]))
        return hc.measure(bg.fan(body.main.points(), head), np.vstack(cover), z_min)

    for band in bands:
        visible, bare = measure(band)
        fails = hc.check(band, visible, bare)
        print('HAIR_COVER', band, 'visible_px(180/140/220)=' + '/'.join(map(str, visible)), 'region_px_bare=' + '/'.join(map(str, bare)), 'ok' if not fails else 'FAIL')
        hc.enforce(band, visible, bare)
    for band in bands:
        if band in ('lod1', 'lod2'):
            LEGACY_HAIRCAP = True
            try:
                old, bare = measure(band)
            finally:
                LEGACY_HAIRCAP = False
            print('HAIR_COVER_CONTROL 1b471ef', band, 'visible_px(180/140/220)=' + '/'.join(map(str, old)), 'FAILS' if hc.check(band, old, bare) else 'PASSES')
            assert hc.check(band, old, bare), f'the 1b471ef hair cap passes the hair cover gate at {band}'
        override = measure(band, 'masked')
        print('HAIR_COVER_CONTROL masked-texel cap', band, 'visible_px(180/140/220)=' + '/'.join(map(str, override[0])), 'FAILS' if hc.check(band, *override) else 'PASSES')
        assert hc.check(band, *override), f'a hair shell on masked texels of the cutout page passes the hair cover gate at {band}'
        solid = measure(band, 'opaque')
        print('HAIR_COVER_CONTROL opaque-texel cap', band, 'visible_px(180/140/220)=' + '/'.join(map(str, solid[0])), 'ok' if not hc.check(band, *solid) else 'FAILS')
        hc.enforce(band, *solid)
    if 'lod1' in bands:
        LEGACY_CAP1A = True
        try:
            old, bare = measure('lod1')
        finally:
            LEGACY_CAP1A = False
        print('HAIR_COVER_CONTROL 1a1d71c lod1 visible_px(180/140/220)=' + '/'.join(map(str, old)), 'FAILS' if hc.check('lod1', old, bare) else 'PASSES')
        assert hc.check('lod1', old, bare), 'the 1a1d71c lod1 hair cap passes the hair cover gate'


def card_report(assets, bands=('lodH', 'lod0')):
    """Card roots from the exported UVs and the painted page (never from the record): the UV-derived root pair of every
    card and flyaway equals the recorded pair and lies on the hair shell within 4 mm. The 1a1d71c and 1b471ef cards, the
    tip-indices-as-roots probe (with the recorded-pair snap and with the UV snap) and a UV flip must fail. The tip gate:
    no card rooted at or below the head centre ends farther than MAX_TIP from the head and the hair shell."""
    from lib import card_gate as cg
    global LEGACY_CARDS, LEGACY_ROOTS, PROBE_TIP_ROOTS, LEGACY_SNAP_RECORD
    cg.negative_controls()
    tint = assets.pages['hair']['tintMask']

    def measure(band, flip=False):
        h = build_parts(band, ['hair_03_short'])['hair_03_short']
        dist, cards, mismatch = [], 0, 0
        for s in h.det.values():
            uvs = [[(u, 1.0 - v) for u, v in f] for f in s.uvs] if flip else s.uvs
            flipped = shapes.Shape()
            flipped.faces, flipped.uvs, flipped.mats, flipped.labels = s.faces, uvs, s.mats, s.labels
            corners = assets.layout.corner_uvs(flipped, key_of('hair_03_short'))
            chan = [cg.sample_page(tint, c, 2)[:len(c)] for c in corners]
            derived = cg.ends(s.faces, uvs, chan)
            mismatch += len(cg.check_record(derived, s.roots))
            dist += cg.root_distances(s.points(), [r for r, _t in derived], h.main.points(), h.main.faces)
            cards += len(derived)
        return dist, cards, mismatch

    def line(tag, band, d, cards, mismatch):
        return (f'{tag} {band} cards={cards} uv_roots_max_mm={max(d) * 1000:.2f} over_4mm={sum(1 for x in d if x > cg.MAX_ROOT)} '
                f'record_mismatch={mismatch}')

    def verdict(band, d, cards, mismatch):
        return cg.check(band, d, cards) + (['record'] if mismatch else [])

    for band in bands:
        d, cards, mismatch = measure(band)
        print(line('CARD_ROOT', band, d, cards, mismatch), 'ok' if not verdict(band, d, cards, mismatch) else 'FAIL')
        cg.enforce(band, d, cards)
        assert not mismatch, f'{band}: the recorded card roots differ from the UV-derived roots'
    probes = (('1a1d71c cards (nearest vertex anchored)', ('LEGACY_ROOTS',)), ('1b471ef cards (unsnapped)', ('LEGACY_CARDS',)),
              ('d2872cb snap with tip indices recorded as roots', ('PROBE_TIP_ROOTS', 'LEGACY_SNAP_RECORD')),
              ('tip indices recorded as roots, UV snap', ('PROBE_TIP_ROOTS',)))
    for name, flags in probes:
        for f in flags:
            globals()[f] = True
        try:
            for band in bands:
                d, cards, mismatch = measure(band)
                bad = verdict(band, d, cards, mismatch)
                print(line(f'CARD_ROOT_CONTROL {name}', band, d, cards, mismatch), 'FAILS' if bad else 'PASSES')
                assert bad, f'the probe "{name}" passes the card gate at {band}'
                if len(flags) == 2 and flags[0] == 'PROBE_TIP_ROOTS':  # the closure-2 probe fails twice: the record and the roots
                    assert mismatch and cg.check(band, d, cards), f'the tip-record probe must fail twice at {band}'
        finally:
            for f in flags:
                globals()[f] = False
    for band in bands:
        d, cards, mismatch = measure(band, flip=True)
        bad = verdict(band, d, cards, mismatch)
        print(line('CARD_ROOT_CONTROL uv_flip', band, d, cards, mismatch), 'FAILS' if bad else 'PASSES')
        assert bad, f'a UV flip passes the card gate at {band}'
    tip_report(assets, bands)


def tip_report(assets, bands=('lodH', 'lod0')):
    """Tip gate: every card (not the flyaways) rooted at or below cg.LOWER_ROOT_Z_MAX stands within cg.MAX_TIP of the head skin
    and the hair shell (cap and locks, no other card); the count of such cards per band is a constant. A card re-rooted
    above the cut must fail the count."""
    from lib import card_gate as cg
    global LEGACY_LOWER
    tint = assets.pages['hair']['tintMask']

    def measure(band):
        parts = build_parts(band, ['body', 'hair_03_short'])
        body, h = parts['body'], parts['hair_03_short']
        head = [f for f, t in zip(body.main.faces, body.main.tags) if t == 'head']
        shell_p = np.vstack([body.main.points(), h.main.points()])
        shell_f = head + [tuple(i + len(body.main.points()) for i in f) for f in h.main.faces]
        s = h.det['cards']
        corners = assets.layout.corner_uvs(s, key_of('hair_03_short'))
        derived = cg.ends(s.faces, s.uvs, [cg.sample_page(tint, c, 2)[:len(c)] for c in corners])
        return s.points(), derived, shell_p, shell_f

    def line(tag, band, d):
        worst = max(d) * 1000 if d else 0.0
        limit = cg.MAX_TIP * 1000
        # over the limit: worst / limit - 1; within it: limit / worst - 1
        margin = (worst / limit - 1 if worst > limit else limit / worst - 1) if worst else 0.0
        print(f'{tag} {band} lower_cards={len(d)} expected={cg.EXPECTED_LOWER[band]} max_tip_mm={worst:.2f} '
              f'limit_mm={limit:.1f} {"overshoot" if worst > limit else "margin"}={margin:+.1%}',
              'FAILS' if cg.check_tips(band, d) else 'ok')

    for band in bands:
        pts, derived, shell_p, shell_f = measure(band)
        d = cg.tip_distances(pts, derived, shell_p, shell_f, cg.LOWER_ROOT_Z_MAX)
        line('CARD_TIP', band, d)
        if band == 'lod0':
            LEGACY_LOWER = True
            try:
                old = measure(band)
            finally:
                LEGACY_LOWER = False
            d0 = cg.tip_distances(old[0], old[1], old[2], old[3], cg.LOWER_ROOT_Z_MAX)
            line('CARD_TIP_CONTROL d2872cb_lower_cards', band, d0)
            assert cg.check_tips(band, d0) and max(d0) >= cg.MAX_TIP * 1.19, 'the d2872cb lod0 cards must fail with the margin'
            moved = pts.copy()
            root = derived[int(np.argmin([pts[list(r)][:, 2].mean() for r, _t in derived]))][0]
            moved[list(root), 2] += 0.2
            d2 = cg.tip_distances(moved, derived, shell_p, shell_f, cg.LOWER_ROOT_Z_MAX)
            line('CARD_TIP_CONTROL one_card_rerooted_above_the_cut', band, d2)
            assert cg.check_tips(band, d2), 'a card re-rooted above the cut must fail the count'
        cg.enforce_tips(band, d)


def decal_report(bands=('lodH', 'lod0')):
    """The chest flag (2 discs) and the mission patch (3 bars) are each at least 90 % visible from the front, judged by
    identity; the 1b471ef placement and every identity probe must fail."""
    from lib import decal_gate as dg
    global LEGACY_DECALS
    dg.negative_controls()
    top_node = 'top_01_cosmonaut_suit'

    def measure(band, edit=None):
        parts = build_parts(band, ['top_01_cosmonaut_suit', 'back_01_cosmonaut_backpack', 'body'])
        decal = parts[top_node].det['patches']
        marks = parts[top_node].marks['decals']
        groups = {n: [list(decal.faces[a:b]) for a, b in rs] for n, rs in marks.items()}
        faces = list(decal.faces)
        if edit:
            groups, faces = edit(groups, faces)
        cover = []
        for n, o in parts.items():
            for k, s in [('', o.main), *o.det.items()]:
                if n == top_node and k == 'patches':
                    continue
                keep = [f for f, m in zip(s.faces, s.mats) if atlas.page_of(m) == 'atlas']  # only opaque-page faces occlude
                cover.append(bg.fan(s.points(), keep))
        return dg.measure(decal.points(), faces, groups, np.vstack(cover))

    from lib import body_gate as bg
    for band in bands:
        m = measure(band)
        print('DECAL_GATE', band, dg.summary(m), 'ok' if not dg.check(band, m) else 'FAIL')
        dg.enforce(band, m)

        def remade(flag, patch):  # a probe: the named primitives as given, the mesh keeps only the faces they name
            groups = {k: v for k, v in (('flag', flag), ('patch', patch)) if v}
            return groups, [f for v in groups.values() for prim in v for f in prim]

        probes = {
            'badge and middle stripe removed': lambda g, f: remade([], [g['patch'][0], g['patch'][2]]),
            'badge only': lambda g, f: remade(g['flag'][:1], []),
            'one stripe only': lambda g, f: remade([], g['patch'][:1]),
            'stripe relabelled into the flag': lambda g, f: ({'flag': g['flag'] + g['patch'][:1], 'patch': g['patch'][1:]}, f),
            'flag omitted': lambda g, f: remade([], g['patch']),
            'patch omitted': lambda g, f: remade(g['flag'], []),
        }
        for name, edit in probes.items():
            m = measure(band, edit)
            print('DECAL_GATE_CONTROL', name, band, dg.summary(m), 'FAILS' if dg.check(band, m) else 'PASSES')
            assert dg.check(band, m), f'the decal probe "{name}" passes the decal gate at {band}'
    LEGACY_DECALS = True
    try:
        for band in bands:
            old = measure(band)
            print('DECAL_GATE_CONTROL 1b471ef', band, dg.summary(old), 'FAILS' if dg.check(band, old) else 'PASSES')
            assert dg.check(band, old), f'the 1b471ef decal placement passes the decal gate at {band}'
    finally:
        LEGACY_DECALS = False


def boot_report(bands=('lod1', 'lod2')):
    """The boot footprint (a cut just above the ground) must be most of the boot length and a real boot width; the
    1b471ef lod2 boot (cone tips) must fail."""
    from lib import boot_gate as bt
    global LEGACY_BOOT
    bt.negative_controls()

    def fp(band):
        boots = build_parts(band, ['shoes_01_cosmonaut_boots'])['shoes_01_cosmonaut_boots'].main
        return bt.footprints(boots.points(), boots.faces)

    def text(pair):
        return ' | '.join(f'{f[0] * 1000:.0f}mm x {f[1] * 1000:.0f}mm of {f[2] * 1000:.0f}mm' for f in pair)

    for band in bands:
        f = fp(band)
        print('BOOT_GATE', band, f'footprint(left | right)={text(f)}', 'ok' if not bt.check_pair(band, f) else 'FAIL')
        bt.enforce_pair(band, f)
    LEGACY_BOOT = True
    try:
        old = fp('lod2')
    finally:
        LEGACY_BOOT = False
    print('BOOT_GATE_CONTROL 1b471ef lod2', f'footprint(left | right)={text(old)}', 'FAILS' if bt.check_pair('lod2', old) else 'PASSES')
    assert bt.check_pair('lod2', old), 'the 1b471ef lod2 boot passes the boot gate'


def hair_gate_report(bands=('lodH', 'lod0')):
    """Lock spread (coefficient of variation of the measured width and length of every lock piece of the main hair mesh)
    per band. Control: every lock built at one size and angle (round 3) must fail, whatever sizes were requested."""
    global LEGACY_UNIFORM
    from lib import hair_gate as hg
    hg.negative_controls()
    for band in bands:
        h = build_parts(band, ['hair_03_short'])['hair_03_short']
        sizes = hg.extents(h.main.points(), h.main.faces)
        cw, cl, fails = hg.check(sizes)
        LEGACY_UNIFORM = True
        try:
            h = build_parts(band, ['hair_03_short'])['hair_03_short']
            uni_sizes = hg.extents(h.main.points(), h.main.faces)
        finally:
            LEGACY_UNIFORM = False
        uni = hg.check(uni_sizes)
        print(f'HAIR_GATE {band} locks={len(sizes)} cv_width={cw:.3f} cv_length={cl:.3f}', 'PASS' if not fails else 'FAIL')
        print(f'HAIR_GATE_CONTROL uniform locks {band} locks={len(uni_sizes)} cv_width={uni[0]:.3f} cv_length={uni[1]:.3f}', 'FAILS' if uni[2] else 'PASSES')
        assert not fails and uni[2], (band, fails, uni)


def lock_report(bands=('lod0',)):
    """Lock stand-off gate (lib/lock_gate.py) on the lod0 main hair mesh; the 7fbb69c locks, one lock moved 30 mm outward
    (a lock that slides down stays on the head and neck skin, so the gate correctly passes it), a
    lock merged into the cap piece and an empty judged set must fail."""
    global LEGACY_LOCKS
    from lib import lock_gate as lg
    lg.negative_controls()

    def measure(band, mutate=None):
        parts = build_parts(band, ['body', 'hair_03_short'])
        body, h = parts['body'], parts['hair_03_short']
        head = [f for f, t in zip(body.main.faces, body.main.tags) if t == 'head']
        pts, faces = h.main.points().copy(), list(h.main.faces)
        if mutate:
            pts, faces = mutate(pts, faces)
        return lg.stand_offs(pts, faces, body.main.points(), head), pts, faces

    for band in bands:
        offs, pts, faces = measure(band)
        worst = max(offs) if offs else 0.0
        pass_margin, fail_margin = lg.margins(lg.FIXED_MAX)
        print(f'LOCK_GATE {band} locks={len(offs)} expected={lg.EXPECTED[band]} max_mm={worst * 1000:.1f} limit_mm={lg.MAX_LOCK * 1000:.1f} '
              f'pass_margin={lg.MAX_LOCK / worst - 1:+.1%} fail_side_margin={lg.OLD_MAX / lg.MAX_LOCK - 1:+.1%}', 'ok' if not lg.check(band, offs) else 'FAIL')
        lg.enforce(band, offs)
        assert min(lg.MAX_LOCK / worst - 1, lg.OLD_MAX / lg.MAX_LOCK - 1) >= lg.MIN_MARGIN, (worst, lg.MAX_LOCK)
        LEGACY_LOCKS = True
        try:
            old, _p, _f = measure(band)
        finally:
            LEGACY_LOCKS = False
        print(f'LOCK_GATE_CONTROL 7fbb69c {band} locks={len(old)} max_mm={max(old) * 1000:.1f} limit_mm={lg.MAX_LOCK * 1000:.1f} '
              f'over={max(old) / lg.MAX_LOCK - 1:+.1%}', 'FAILS' if lg.check(band, old) else 'PASSES')
        assert lg.check(band, old), 'the 7fbb69c lod0 locks pass the lock gate'
        _c, locks = lg.pieces(pts, faces)

        def outward(p, f):
            p = p.copy()
            out = p[locks[0]] - HAIR_C
            p[locks[0]] = p[locks[0]] + 0.03 * out / np.linalg.norm(out, axis=1, keepdims=True)
            return p, f

        moved, _p, _f = measure(band, outward)
        print(f'LOCK_GATE_CONTROL one_lock_30mm_out {band} max_mm={max(moved) * 1000:.1f}', 'FAILS' if lg.check(band, moved) else 'PASSES')
        assert lg.check(band, moved), 'a lock moved 30 mm off the head passes the lock gate'

        def merge(p, f):
            return p, f + [(int(_c[0]), int(locks[0][0]), int(locks[0][1]))]

        merged, _p, _f = measure(band, merge)
        print(f'LOCK_GATE_CONTROL lock_merged_into_cap {band} locks={len(merged)} expected={lg.EXPECTED[band]}', 'FAILS' if lg.check(band, merged) else 'PASSES')
        assert lg.check(band, merged), 'a lock merged into the cap piece passes the lock gate'
        print(f'LOCK_GATE_CONTROL empty_set {band}', 'FAILS' if lg.check(band, []) else 'PASSES')
        assert lg.check(band, []), 'an empty judged set passes the lock gate'


def face_gate_report(assets, bands=ALL_BANDS, controls=True):
    """Face gate on the exported atlas PNG through each band's own head UVs; the round-3 painting must fail it.

    The control runs this same function (same read line) on an assets copy whose atlas path is a PNG holding the
    round-3 painting, with the in-memory snapshot left intact: it changes only the path."""
    from lib import face_gate as fg
    from lib import png
    if controls:
        fg.negative_controls()
    layout, size = assets.layout, atlas.PAGES['atlas']
    hair, lip = (atlas.rgb(atlas.CLASSES[k][0]) for k in ('hair', 'lip'))
    rigs = {}
    for band in bands:
        body = build_parts(band, ['body'])['body']
        label = body.marks['head']
        pts = body.main.points()
        tris, uvs = [], []
        for f, uv, lab in zip(body.main.faces, body.main.uvs, body.main.labels):
            if lab != label:
                continue
            for k in range(1, len(f) - 1):
                tris.append(pts[[f[0], f[k], f[k + 1]]])
                px = [layout.map_uv(f'body|{label}', uv[i]) for i in (0, k, k + 1)]
                uvs.append([(u * size, (1.0 - v) * size) for u, v in px])
        rigs[band] = (np.array(tris), np.array(uvs))

    exported = png.read_png(assets.paths['atlas']['baseColor'])
    assert exported.shape[:2] == (size, size), exported.shape
    for band in bands:
        m = fg.measure(fg.render(exported, *rigs[band]), hair, lip, None)
        need_nose = band in ('lod1', 'lod2')
        fails = fg.check(band, m, need_nose)
        print('FACE_GATE', fg.summary(band, m), 'PASS' if not fails else 'FAIL ' + '; '.join(fails))
        fg.enforce(band, m, need_nose)
    if not controls:
        return
    legacy = assets.faces['pre'].copy()
    face_features(legacy, layout, build_parts('lodH', ['body']), legacy=True)
    real = Path(assets.paths['atlas']['baseColor'])
    probe = real.with_name('face_gate_liar_probe.png')
    liar = copy.copy(assets)
    liar.paths = {**assets.paths, 'atlas': {**assets.paths['atlas'], 'baseColor': probe}}
    try:
        png.write_png(probe, np.clip(legacy + 0.5, 0, 255).astype(np.uint8))
        for band in ('lod1', 'lod2'):
            try:
                face_gate_report(liar, (band,), controls=False)
            except AssertionError as err:
                text = str(err)
                print('FACE_GATE_CONTROL round3 png', band, 'FAILS', text[:300])
                assert 'brow' in text, f'face gate control failed at {band} but not on the brows: {text}'
            else:
                raise AssertionError(f'face gate control (round-3 painting in the exported PNG) passed at {band}')
    finally:
        probe.unlink(missing_ok=True)


def shape_gate_report(bands=ALL_BANDS):
    """Numbers for the shape gates (brow mirror, crotch flatness, hair over the brows); asserts them."""
    from lib import hand_gate as hg
    from lib import shape_gates as sg
    sg.negative_controls()
    hg.negative_controls()
    rows = []
    for band in bands:
        parts = build_parts(band, ['body', 'top_01_cosmonaut_suit', 'bottom_01_cosmonaut_suit', 'hair_03_short'])
        for side, name in ((1, 'L'), (-1, 'R')):
            if band == 'lod2' and side == -1:
                continue  # lod2 keeps only the left limb of each region
            hm = hand_metrics(parts['top_01_cosmonaut_suit'], side)
            bad = hg.check_hand(band, hm)
            print('HAND_GATE', hg.summary(band, name, hm), ('FAIL ' + '; '.join(bad)) if bad else ('ok' if band in hg.GATED else 'reported'))
            hg.enforce_hand(band, name, hm)
            if band in ('lodH', 'lod0', 'lod1'):
                global LEGACY_HAND
                LEGACY_HAND = True
                try:
                    old = hand_metrics(build_parts(band, ['top_01_cosmonaut_suit'])['top_01_cosmonaut_suit'], side)
                finally:
                    LEGACY_HAND = False
                oldbad = hg.check_hand(band, old)
                print('HAND_GATE_CONTROL 4de3fa5', hg.summary(band, name, old), 'FAILS' if oldbad else 'PASSES')
                assert oldbad, f'the 4de3fa5 hand passes the turntable gate at {band} {name}'
        suit = [parts[n].main.points() for n in ('top_01_cosmonaut_suit', 'bottom_01_cosmonaut_suit')]
        for n in ('top_01_cosmonaut_suit', 'bottom_01_cosmonaut_suit'):
            suit += [sh.points() for sh in parts[n].det.values()]
        ext = sg.check_crotch(np.vstack(suit), CROTCH_Z)
        row = f'{band} crotch_extent_mm={ext * 1000:.2f}'
        if LEVEL[band] >= 2:
            brows = parts['body'].det['brows'].points()
            half = len(brows) // 2
            err = sg.check_mirror(brows[:half], brows[half:])
            hair = np.vstack([parts['hair_03_short'].main.points()] + [sh.points() for sh in parts['hair_03_short'].det.values()])
            gap = sg.check_brow_clearance(hair, float(brows[:, 2].max()))
            row += f' brow_mirror_mm={err * 1000:.4f} hair_over_brow_mm={gap * 1000:.1f}'
        rows.append(row)
        print('SHAPE_GATE', row)
    return rows


def measure_height(objects):
    """Bare body height (the body mesh) and the height with every part, in metres, in the bind pose."""
    def top_bottom(objs):
        zs = [(o.matrix_world @ mathutils.Vector(c)).z for o in objs for c in o.bound_box]
        return min(zs), max(zs)
    body = [o for o in objects if o.name.startswith('body_lod')]
    low, high = top_bottom(body)
    low_all, high_all = top_bottom(objects)
    return high - low, high_all - min(low, low_all)


LID_JOINTS = {'l': ('j22_lid_up_l', 'j23_lid_lo_l'), 'r': ('j24_lid_up_r', 'j25_lid_lo_r')}


def lid1_gate_report(assets, arm, objects):
    """Gate 6b: painted-eye pixels visible in the front view of the posed lod1 head, closed against open. Every control
    goes through the same measuring call (`count`) and changes only the pose, the patch faces or the patch weights."""
    from lib import lid_gate as lg
    from lib import png
    obj = next(o for o in objects['lod1'] if o.name.startswith('body_'))
    exported = png.read_png(assets.paths['atlas']['baseColor'])
    size = exported.shape[0]
    colours = [atlas.rgb(atlas.CLASSES[k][0]) for k in ('iris', 'pupil', 'eye_hi')]
    groups = {g.index: g.name for g in obj.vertex_groups}
    lid_names = {j for pair in LID_JOINTS.values() for j in pair}
    weights = [{groups[g.group]: g.weight for g in v.groups} for v in obj.data.vertices]
    patch_faces = {p.index for p in obj.data.polygons if all(lid_names & set(weights[i]) for i in p.vertices)}
    heads = rigspec.joint_positions()

    def pose(up, lo):
        for pb in arm.pose.bones:
            pb.matrix_basis = mathutils.Matrix.Identity(4)
        bpy.context.view_layer.update()
        for side, (ju, jl) in LID_JOINTS.items():
            for name, deg in ((ju, up), (jl, -lo)):
                head = mathutils.Vector(heads[name][0])
                rot = mathutils.Matrix.Translation(head) @ mathutils.Matrix.Rotation(math.radians(deg), 4, 'X') @ mathutils.Matrix.Translation(-head)
                arm.pose.bones[name].matrix = rot @ arm.pose.bones[name].matrix
        bpy.context.view_layer.update()

    def count(up, lo, drop=False):
        pose(up, lo)
        ev = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
        mesh = ev.to_mesh()
        mesh.calc_loop_triangles()
        pts = np.array([tuple(obj.matrix_world @ v.co) for v in mesh.vertices])
        uv = np.array([tuple(d.uv) for d in mesh.uv_layers[0].data])
        tris, uvs = [], []
        for t in mesh.loop_triangles:
            if drop and t.polygon_index in patch_faces:
                continue
            tris.append(pts[list(t.vertices)])
            uvs.append(np.stack([uv[i] * size * np.array([1.0, -1.0]) + np.array([0.0, size]) for i in t.loops]))
        ev.to_mesh_clear()
        tris, uvs = np.array(tris), np.array(uvs)
        return sum(lg.visible_eye_pixels(exported, tris, uvs, colours, s) for s in ('l', 'r'))

    def regroup(fn):
        patch_verts = {i for p in obj.data.polygons if p.index in patch_faces for i in p.vertices}
        saved = {i: weights[i] for i in patch_verts}
        for i, w in saved.items():
            for g in obj.vertex_groups:
                g.remove([i])
            for name, value in fn(w).items():
                obj.vertex_groups[name].add([i], value, 'REPLACE')
        return saved

    def restore(saved):
        for i, w in saved.items():
            for g in obj.vertex_groups:
                g.remove([i])
            for name, value in w.items():
                obj.vertex_groups[name].add([i], value, 'REPLACE')

    closed = lids_mod.PATH_KEYS[-1]
    opened = count(0, 0)
    assert opened >= lg.OPEN_MIN, f'GATE_6B open count {opened} under {lg.OPEN_MIN}: the painted eye is not visible at lod1 open'
    rows = {'shipped closed': count(*closed), 'patches removed': count(*closed, drop=True),
            'upper only': count(closed[0], 0), 'lid keys (60,63)': count(60.0, 63.0), 'lid keys (75,70)': count(75.0, 70.0)}

    up_to = {'j23_lid_lo_l': 'j22_lid_up_l', 'j25_lid_lo_r': 'j24_lid_up_r'}
    saved = regroup(lambda w: {up_to.get(j, j): v for j, v in w.items()})
    rows['lower weighted to upper'] = count(*closed)
    restore(saved)
    saved = regroup(lambda w: {'j05_head': 1.0})
    rows['weights left on j05'] = count(*closed)
    restore(saved)
    print(f'GATE_6B raw {opened} {rows}', flush=True)
    again = count(*closed)
    assert again == rows['shipped closed'], f'GATE_6B control restore changed the shipped count: {again} vs {rows["shipped closed"]}; rows {rows}'
    pose(0, 0)

    print(f'GATE_6B open {opened} px (min {lg.OPEN_MIN}); patch faces {len(patch_faces)}')
    shipped = rows['shipped closed'] / opened
    assert shipped <= lg.LIMIT, f'GATE_6B closed {rows["shipped closed"]} px = {shipped:.1%} of open, limit {lg.LIMIT:.0%}'
    for name, n in rows.items():
        frac = n / opened
        side = 'under' if frac <= lg.LIMIT else 'over'
        print(f'GATE_6B {name}: {n} px = {frac:.1%} of open ({side} the {lg.LIMIT:.0%} limit; margin {frac / lg.LIMIT - 1:+.0%})')
    for name in ('patches removed', 'upper only', 'lower weighted to upper', 'weights left on j05'):
        assert rows[name] / opened > lg.LIMIT * 1.19, f'GATE_6B control "{name}" does not fail the limit with a 19 % margin: {rows[name]} px'


def main():
    from lib import cli, export, scene
    args = cli.parse_args(lambda parser: (parser.add_argument('--out', required=True),
                                          parser.add_argument('--body', default='male', choices=sorted(bodies.BODIES))))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    scene.reset_scene()
    assets = prepare(out_dir)
    arm, objects, stats = build_character(ALL_BANDS, assets, body=args.body)
    for band in ALL_BANDS:
        total = sum(t for (node, _d, b2), t in stats.items() if b2 == band and node != 'hair_03_short_cropped')
        print(f'TRIANGLES {band} {total}')
    for (node, d, band), t in sorted(stats.items()):
        print('NODE_TRIANGLES', band, node, d or '-', t)
    for page, (rows, area) in assets.layout.fill.items():
        size = atlas.PAGES[page]
        print(f'ATLAS {page} {size}px rows_used={rows} fill={area / (size * size):.3f} density={atlas.DENSITY[page]}')
    shape_gate_report()
    body_visibility_report(assets)
    hair_cover_report(assets)
    boot_report()
    decal_report()
    card_report(assets)
    face_gate_report(assets)
    lid1_gate_report(assets, arm, objects)
    hair_gate_report()
    lock_report()
    bare, total = measure_height(objects['lodH'])
    shell = [o for o in objects['lodH'] if 'dome' in o.name]
    shell_top = max((o.matrix_world @ mathutils.Vector(c)).z for o in shell for c in o.bound_box)
    print(f'HEIGHT bare={bare:.4f} shell_apex={shell_top:.4f} composition={total:.4f}')
    assert abs(bare - 1.2) <= 0.05 and abs(total - 1.262) <= 0.003 and total <= shell_top + 0.001, (bare, shell_top, total)
    print(f'BINDPOSE {rigspec.BIND_POSE}')
    from characters import clips
    clips.author(arm, objects['lod0'])
    suffix = '' if args.body == 'male' else '_' + args.body
    export.export_glb(out_dir / f'cosmonaut{suffix}.glb')
    (out_dir / f'cosmonaut{suffix}.materials.json').write_text(json.dumps(assets.materials_json, indent=2, sort_keys=True) + '\n')
    print('COSMONAUT_OK', out_dir / f'cosmonaut{suffix}.glb')


if __name__ == '__main__':
    main()
