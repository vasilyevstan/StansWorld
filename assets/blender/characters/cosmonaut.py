"""The male Small Cosmonaut (catalog archetype 1): blockout geometry, skinned to the shared rig.

Run: Blender -b --factory-startup --python-exit-code 1 -P cosmonaut.py -- --out <stage dir>
The contact-sheet runner imports `build_character` instead. Units are metres, Z up, the character
faces -Y, its left side is +X. Bands are built from the same parametric code with a detail factor.
"""

import math
import sys
from pathlib import Path

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib import rigspec, shapes  # noqa: E402
from lib.shapes import Shape, capsule, disc, ellipsoid, loft, path_tube, pillbox, stations_loft  # noqa: E402

BAND_DETAIL = {'lodH': 1.0, 'lod0': 0.41}
NODES = [
    'body',
    'top_01_cosmonaut_suit',
    'bottom_01_cosmonaut_suit',
    'shoes_01_cosmonaut_boots',
    'headwear_01_cosmonaut_dome',
    'back_01_cosmonaut_backpack',
    'hair_03_short',
]

# catalog preset (archetype 1): skin 3, hair colour 3, colourways top/bottom/headwear 1, shoes 18, back 7
PALETTE = {
    'skin': ('#e3b48f', 0.55, 0.0),
    'hair': ('#4a2b1a', 0.6, 0.0),
    'eye_white': ('#f4f1ea', 0.15, 0.0),
    'iris': ('#6b4a2a', 0.25, 0.0),
    'pupil': ('#0b0b0d', 0.2, 0.0),
    'lip': ('#c9685f', 0.5, 0.0),
    'suit_main': ('#e8edf0', 0.72, 0.0),
    'suit_trim': ('#2f6fbd', 0.65, 0.0),
    'suit_accent': ('#f0852d', 0.6, 0.0),
    'suit_dark': ('#2c3136', 0.55, 0.0),
    'metal': ('#b9c0c7', 0.28, 1.0),
    'rubber': ('#1f2226', 0.85, 0.0),
    'boot_main': ('#34383d', 0.6, 0.0),
    'boot_trim': ('#f2b632', 0.6, 0.0),
    'pack_main': ('#4d5a66', 0.6, 0.0),
    'pack_trim': ('#c9d2d9', 0.6, 0.0),
    'pack_accent': ('#e05a47', 0.55, 0.0),
}
EMISSIVE = {'eye_hi': ('#ffffff', 3.0), 'light_green': ('#5cff9a', 4.0), 'light_red': ('#ff4d3d', 4.0),
            'light_cyan': ('#6fe8ff', 3.0)}

HEAD_C = np.array(rigspec.HEAD_CENTER)
HEAD_R = np.array([0.178, 0.170, 0.200])
CHEEK = 0.20

REGIONS = ['head', 'torso', 'arms', 'hands', 'hips', 'legs', 'feet']

# (joints allowed to carry a vertex of that tag, joints favoured by a multiplier)

def _finger_names(side):
    spec = rigspec.load_spec()
    return [j['name'] for j in spec['joints'] if j['name'].endswith(f'_{side}') and any(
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
        'rigid_head': (['j05_head'], None),
        'hair': (['j05_head'], None),
        'pack': (['j03_spine2'], None),
        'antenna': (['j03_spine2', 'j41_antenna_1', 'j42_antenna_2'], None),
    }


def linear(hexstr):
    h = hexstr.lstrip('#')
    c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(((x + 0.055) / 1.055) ** 2.4 if x > 0.04045 else x / 12.92 for x in c) + (1.0,)


def make_materials():
    mats = {}
    for name, (colour, rough, metal) in PALETTE.items():
        m = bpy.data.materials.new(name)
        m.use_nodes = True
        b = m.node_tree.nodes['Principled BSDF']
        b.inputs['Base Color'].default_value = linear(colour)
        b.inputs['Roughness'].default_value = rough
        b.inputs['Metallic'].default_value = metal
        mats[name] = m
    for name, (colour, strength) in EMISSIVE.items():
        m = bpy.data.materials.new(name)
        m.use_nodes = True
        b = m.node_tree.nodes['Principled BSDF']
        b.inputs['Base Color'].default_value = linear(colour)
        b.inputs['Emission Color'].default_value = linear(colour)
        b.inputs['Emission Strength'].default_value = strength
        mats[name] = m
    m = bpy.data.materials.new('glass')
    m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (0.82, 0.93, 1.0, 1.0)
    b.inputs['Roughness'].default_value = 0.02
    b.inputs['IOR'].default_value = 1.03
    b.inputs['Transmission Weight'].default_value = 1.0
    b.inputs['Alpha'].default_value = 1.0
    mats['glass'] = m
    return mats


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


def head_surface_y(x, z):
    """Front (-Y) surface of the deformed head at (x, z)."""
    dz = z - HEAD_C[2]
    t = min(max(-dz / HEAD_R[2], 0.0), 1.0)
    f = 1.0 - CHEEK * t ** 1.6
    inside = 1.0 - (x / (HEAD_R[0] * f)) ** 2 - (dz / HEAD_R[2]) ** 2
    return HEAD_C[1] - HEAD_R[1] * f * math.sqrt(max(inside, 0.0))


TORSO = [  # z, half width, half depth of the bare torso
    (0.335, 0.0, 0.0), (0.345, 0.075, 0.058), (0.385, 0.130, 0.100), (0.42, 0.145, 0.108),
    (0.50, 0.135, 0.100), (0.60, 0.145, 0.108), (0.68, 0.152, 0.106), (0.722, 0.125, 0.090),
    (0.745, 0.070, 0.055), (0.752, 0.0, 0.0),
]


def torso_at(z, inflate=0.0):
    zs = [t[0] for t in TORSO]
    w = float(np.interp(z, zs, [t[1] for t in TORSO]))
    d = float(np.interp(z, zs, [t[2] for t in TORSO]))
    return (0.0, 0.0, z), d + inflate, w + inflate  # (position, r_front, r_side)


class Builder:
    def __init__(self, band):
        self.band = band
        self.q = BAND_DETAIL[band]

    def seg(self, n):
        return max(8, 2 * round(n * self.q / 2))

    def rings(self, n):
        return max(3, round(n * self.q))


def arm_dir(s):
    return rigspec._arm_dir(s)


def frame_z(d):
    """Axes rows for an ellipsoid whose long axis is `d`: (thickness, width, length)."""
    e_z = shapes.unit(d)
    e_y = np.array([0.0, 1.0, 0.0])
    e_x = shapes.unit(np.cross(e_y, e_z))
    return np.array([e_x, e_y, e_z])


def mirror_x(p):
    return np.array([-p[0], p[1], p[2]])


# ---- parts ------------------------------------------------------------------------------------

def build_body(b):
    sh = Shape()
    P = rigspec.joint_positions()
    S, R = b.seg, b.rings
    # head
    t = Shape()
    ellipsoid(t, HEAD_C, HEAD_R, S(40), R(28), 'skin', 'head')
    t.set_points(head_deform(t.points()))
    sh.merge(t)
    capsule(sh, (0, 0, 0.715), (0, 0, 0.83), 0.058, 0.056, S(20), R(4), 'skin', 'head', mid=2)
    for s in (1, -1):
        ellipsoid(sh, (0.172 * s, 0.006, 0.985), (0.013, 0.028, 0.034), S(14), R(8), 'skin', 'head')
    ellipsoid(sh, (0, head_surface_y(0, 0.945) + 0.002, 0.945), (0.016, 0.019, 0.016), S(14), R(8), 'skin', 'head')
    for s in (1, -1):
        x, z = 0.075 * s, 0.975
        ye = -0.140
        ellipsoid(sh, (x, ye, z), (0.036, 0.030, 0.042), S(24), R(16), 'eye_white', 'head')
        ellipsoid(sh, (x, -0.158, z - 0.003), (0.024, 0.014, 0.027), S(20), R(12), 'iris', 'head')
        ellipsoid(sh, (x, -0.1625, z - 0.003), (0.012, 0.012, 0.0135), S(14), R(8), 'pupil', 'head')
        ellipsoid(sh, (x + 0.008 * s, -0.1655, z + 0.009), (0.0065, 0.008, 0.0075), S(10), R(6), 'eye_hi', 'head')
        brow = [(x + (i - 2) * 0.016 * s, 0, 1.040 + 0.004 * (1 - abs(i - 2) / 2) + 0.005 * (i - 2) * 0.5) for i in range(5)]
        brow = [(px, head_surface_y(px, pz) - 0.002, pz) for px, _y, pz in brow]
        path_tube(sh, brow, 0.0065, S(8), 'hair', 'head')
    smile = []
    for i in range(7):
        x = (i - 3) * 0.0115
        z = 0.905 + 0.016 * (x / 0.0345) ** 2
        smile.append((x, head_surface_y(x, z) - 0.002, z))
    path_tube(sh, smile, 0.0055, S(8), 'lip', 'head')
    # torso and hips
    hip_st = [torso_at(z) for z in (0.335, 0.345, 0.385, 0.42)]
    tor_st = [torso_at(z) for z in (0.42, 0.50, 0.60, 0.68, 0.722, 0.745, 0.752)]
    stations_loft(sh, hip_st, S(32), 'skin', 'hips')
    stations_loft(sh, tor_st, S(32), 'skin', 'torso')
    # limbs
    for s in (1, -1):
        side = 'l' if s == 1 else 'r'
        n = 6 if s == 1 else 10
        sh_p, el, wr = P[f'j{n + 1:02d}_upper_arm_{side}'][0], P[f'j{n + 2:02d}_forearm_{side}'][0], P[f'j{n + 3:02d}_hand_{side}'][0]
        capsule(sh, sh_p, el, 0.052, 0.046, S(20), R(5), 'skin', 'arms')
        capsule(sh, el, wr, 0.046, 0.040, S(20), R(4), 'skin', 'arms', cap0=False, cap1=False)
        d = arm_dir(s)
        ellipsoid(sh, wr + d * 0.042, (0.022, 0.036, 0.047), S(20), R(12), 'skin', 'hands', axes=frame_z(d))
        base = 44 if side == 'l' else 54
        for i, fname in enumerate(('thumb', 'index', 'middle', 'ring', 'pinky')):
            a1, a2 = P[f'j{base + 2 * i:02d}_{fname}_1_{side}'], P[f'j{base + 2 * i + 1:02d}_{fname}_2_{side}']
            r = 0.0115 if fname == 'thumb' else 0.0105
            capsule(sh, a1[0], a1[1], r, r * 0.95, S(10), R(3), 'skin', 'hands', mid=1)
            capsule(sh, a2[0], a2[1], r * 0.95, r * 0.85, S(10), R(3), 'skin', 'hands', mid=1)
        leg_n = 14 if s == 1 else 18
        hip, knee, ankle = (P[f'j{leg_n:02d}_thigh_{side}'][0], P[f'j{leg_n + 1:02d}_shin_{side}'][0],
                            P[f'j{leg_n + 2:02d}_foot_{side}'][0])
        capsule(sh, hip, knee, 0.062, 0.052, S(20), R(5), 'skin', 'legs')
        capsule(sh, knee, ankle, 0.052, 0.042, S(20), R(4), 'skin', 'legs')
        x = ankle[0]
        foot = [((x, 0.092, 0.045), 0, 0), ((x, 0.086, 0.047), 0.040, 0.040), ((x, 0.05, 0.05), 0.048, 0.050),
                ((x, -0.02, 0.046), 0.050, 0.040), ((x, -0.09, 0.040), 0.050, 0.034),
                ((x, -0.15, 0.034), 0.042, 0.028), ((x, -0.175, 0.030), 0, 0)]
        stations_loft(sh, foot, S(20), 'skin', 'feet', front=(1, 0, 0))
    return sh


def suit_profile_stations(z0, z1, inflate, n):
    return [torso_at(z, inflate) for z in np.linspace(z0, z1, n)]


def build_suit_top(b):
    sh = Shape()
    P = rigspec.joint_positions()
    S, R = b.seg, b.rings
    st = suit_profile_stations(0.385, 0.738, 0.016, R(9))
    st[-1] = ((0, 0, 0.745), 0.086, 0.093)
    stations_loft(sh, st, S(36), 'suit_main', 'torso', cap_start=False, cap_end=False)
    # collar
    stations_loft(sh, [((0, 0, 0.728), 0.100, 0.107), ((0, 0, 0.758), 0.096, 0.101)], S(32), 'suit_trim', 'torso', p=2.0)
    # belt
    stations_loft(sh, [((0, 0, 0.425), 0.128, 0.165), ((0, 0, 0.462), 0.124, 0.160)], S(36), 'suit_trim', 'torso', p=2.3)
    pillbox(sh, (0, -0.127, 0.443), (0.022, 0.026, 0.008), S(16), 'metal', 'torso', axis_dir=(0, -1, 0), front=(0, 0, 1))
    # chest panel, lights, buttons
    pillbox(sh, (0, -0.126, 0.602), (0.036, 0.047, 0.010), S(16), 'suit_dark', 'torso', axis_dir=(0, -1, 0), front=(0, 0, 1), p=5.0)
    pillbox(sh, (0, -0.1345, 0.618), (0.013, 0.030, 0.003), S(12), 'light_cyan', 'torso', axis_dir=(0, -1, 0), front=(0, 0, 1))
    for i, (mat, dx) in enumerate((('suit_accent', -0.025), ('light_green', 0.0), ('light_red', 0.025))):
        ellipsoid(sh, (dx, -0.1345, 0.584), (0.0085, 0.0045, 0.0085), S(12), R(5), mat, 'torso')
    # patches: mission patch (left chest) and a flag decal on the left sleeve
    disc(sh, (0.088, -0.113, 0.642), (0.35, -0.93, 0), 0.024, 0.006, S(20), 'suit_trim', 'torso')
    disc(sh, (0.088, -0.1165, 0.642), (0.35, -0.93, 0), 0.015, 0.006, S(20), 'suit_accent', 'torso')
    # hoses from the chest connectors round the ribs to the backpack
    for s in (1, -1):
        conn = (0.052 * s, -0.133, 0.566)
        capsule(sh, (conn[0], conn[1] + 0.016, conn[2]), (conn[0], conn[1] - 0.008, conn[2]), 0.0165, 0.0165, S(12), R(2), 'metal', 'torso', cap0=False, front=(0, 0, 1))
        path = []
        for th in np.linspace(0.55, 2.55, 11):
            path.append((s * 0.176 * math.sin(th), -0.135 * math.cos(th) - 0.002, 0.57 - 0.03 * math.sin(th * 0.5)))
        path_tube(sh, [(conn[0], conn[1], conn[2])] + path[1:], 0.0115, S(10), 'suit_dark', 'torso')
    # sleeves, cuffs, gloves
    for s in (1, -1):
        side = 'l' if s == 1 else 'r'
        n = 6 if s == 1 else 10
        sh_p, el, wr = P[f'j{n + 1:02d}_upper_arm_{side}'][0], P[f'j{n + 2:02d}_forearm_{side}'][0], P[f'j{n + 3:02d}_hand_{side}'][0]
        d = arm_dir(s)
        capsule(sh, sh_p, el, 0.067, 0.061, S(24), R(6), 'suit_main', 'arms')
        capsule(sh, el, wr - d * 0.008, 0.061, 0.054, S(24), R(4), 'suit_main', 'arms', cap0=False, cap1=False)
        capsule(sh, wr - d * 0.032, wr + d * 0.010, 0.0615, 0.0615, S(24), R(2), 'suit_trim', 'arms', cap0=False, cap1=False, mid=1)
        # glove: chunky palm and five fingers
        ellipsoid(sh, wr + d * 0.042, (0.030, 0.043, 0.054), S(20), R(12), 'suit_main', 'hands', axes=frame_z(d))
        base = 44 if side == 'l' else 54
        for i, fname in enumerate(('thumb', 'index', 'middle', 'ring', 'pinky')):
            a1, a2 = P[f'j{base + 2 * i:02d}_{fname}_1_{side}'], P[f'j{base + 2 * i + 1:02d}_{fname}_2_{side}']
            r = 0.0145 if fname == 'thumb' else 0.0135
            capsule(sh, a1[0], a1[1], r, r * 0.95, S(10), R(3), 'suit_main', 'hands', mid=1)
            capsule(sh, a2[0], a2[1], r * 0.95, r * 0.85, S(10), R(3), 'suit_main', 'hands', mid=1)
    return sh


def build_suit_bottom(b):
    sh = Shape()
    P = rigspec.joint_positions()
    S, R = b.seg, b.rings
    st = suit_profile_stations(0.338, 0.46, 0.012, R(6))
    stations_loft(sh, st, S(36), 'suit_main', 'hips', cap_start=True, cap_end=False)
    for s in (1, -1):
        side = 'l' if s == 1 else 'r'
        n = 14 if s == 1 else 18
        hip, knee, ankle = P[f'j{n:02d}_thigh_{side}'][0], P[f'j{n + 1:02d}_shin_{side}'][0], P[f'j{n + 2:02d}_foot_{side}'][0]
        capsule(sh, hip, knee, 0.072, 0.064, S(24), R(6), 'suit_main', 'legs')
        hem = np.array([knee[0], 0.0, 0.145])
        capsule(sh, knee, hem, 0.064, 0.061, S(24), R(4), 'suit_main', 'legs', cap0=False, cap1=False)
        capsule(sh, hem + (0, 0, 0.012), hem - (0, 0, 0.018), 0.0665, 0.0665, S(24), R(2), 'suit_trim', 'legs', cap0=False, cap1=False, mid=1)
        ellipsoid(sh, (knee[0], -0.050, knee[2]), (0.046, 0.020, 0.052), S(16), R(8), 'suit_dark', 'legs')
        pillbox(sh, (s * 0.1555, -0.01, 0.285), (0.042, 0.012, 0.0085), S(12), 'suit_trim', 'legs', axis_dir=(s, 0, 0), front=(0, 0, 1))
    return sh


def build_boots(b):
    sh = Shape()
    S, R = b.seg, b.rings
    for s in (1, -1):
        x = (rigspec.LEG_X + 0.005) * s
        capsule(sh, (x, 0, 0.165), (x, 0, 0.070), 0.0615, 0.062, S(24), R(2), 'boot_main', 'boot', cap0=False, cap1=False, mid=1)
        capsule(sh, (x, 0, 0.158), (x, 0, 0.188), 0.0650, 0.0650, S(24), R(2), 'boot_trim', 'boot', cap0=False, cap1=False, mid=1)
        st = [((x, 0.102, 0.058), 0, 0), ((x, 0.094, 0.060), 0.046, 0.046), ((x, 0.055, 0.066), 0.062, 0.062),
              ((x, -0.02, 0.060), 0.066, 0.052), ((x, -0.09, 0.050), 0.068, 0.044),
              ((x, -0.15, 0.042), 0.060, 0.036), ((x, -0.20, 0.036), 0.036, 0.026), ((x, -0.212, 0.034), 0, 0)]
        stations_loft(sh, st, S(28), 'boot_main', 'boot', front=(1, 0, 0), p=2.4)
        sole = [((x, 0.104, 0.014), 0, 0), ((x, 0.097, 0.014), 0.049, 0.014), ((x, 0.055, 0.014), 0.067, 0.014),
                ((x, -0.02, 0.014), 0.072, 0.014), ((x, -0.09, 0.014), 0.074, 0.014),
                ((x, -0.15, 0.014), 0.066, 0.014), ((x, -0.205, 0.014), 0.040, 0.014), ((x, -0.218, 0.014), 0, 0)]
        stations_loft(sh, sole, S(28), 'rubber', 'boot', front=(1, 0, 0), p=3.0)
        mid = [((x, 0.098, 0.032), 0, 0), ((x, 0.092, 0.032), 0.050, 0.005), ((x, 0.055, 0.032), 0.0685, 0.005),
               ((x, -0.02, 0.032), 0.0735, 0.005), ((x, -0.09, 0.032), 0.0755, 0.005),
               ((x, -0.15, 0.032), 0.0675, 0.005), ((x, -0.205, 0.032), 0.041, 0.005), ((x, -0.214, 0.032), 0, 0)]
        stations_loft(sh, mid, S(28), 'boot_trim', 'boot', front=(1, 0, 0), p=3.0)
        pillbox(sh, (x, -0.075, 0.094), (0.032, 0.062, 0.008), S(12), 'metal', 'boot', axis_dir=(0, 0, 1), front=(0, -1, 0), p=3.0)
    return sh


def build_dome(b):
    sh = Shape()
    S, R = b.seg, b.rings
    prof = [(0.775, 0.150), (0.82, 0.160), (0.87, 0.178), (0.93, 0.200), (1.00, 0.214), (1.08, 0.212),
            (1.15, 0.192), (1.21, 0.150), (1.245, 0.090), (1.262, 0.0)]
    zs = np.linspace(0.775, 1.262, R(14))
    rad = np.interp(zs, [p[0] for p in prof], [p[1] for p in prof])
    rad = [float(r) if i < len(zs) - 1 else 0.0 for i, r in enumerate(rad)]
    # smooth the dome profile with a cosine round-off at the crown
    st = [((0, 0, float(z)), r, r) for z, r in zip(zs, rad)]
    stations_loft(sh, st, S(44), 'glass', 'rigid_head', cap_start=False)
    # rim band: the text region of the SLEEPING band (55 mm tall), flanked by metal rings
    stations_loft(sh, [((0, 0, 0.735), 0.164, 0.164), ((0, 0, 0.792), 0.168, 0.168)], S(44), 'suit_trim', 'rigid_head')
    for z, r in ((0.733, 0.172), (0.797, 0.172)):
        stations_loft(sh, [((0, 0, z - 0.006), r - 0.004, r - 0.004), ((0, 0, z + 0.006), r, r)], S(44), 'metal', 'rigid_head')
    # two side lamps on the ring
    for s in (1, -1):
        ellipsoid(sh, (0.17 * s, -0.02, 0.765), (0.014, 0.02, 0.014), S(10), R(5), 'light_cyan', 'rigid_head')
    return sh


def build_backpack(b):
    sh = Shape()
    S, R = b.seg, b.rings
    pillbox(sh, (0, 0.178, 0.565), (0.058, 0.110, 0.140), S(24), 'pack_main', 'pack', p=4.0, axis_dir=(0, 0, 1),
            front=(0, 1, 0), round_scale=(0.80, 0.95))
    pillbox(sh, (0, 0.126, 0.565), (0.050, 0.095, 0.010), S(20), 'pack_trim', 'pack', p=4.0, axis_dir=(0, 1, 0),
            front=(0, 0, 1))
    for s in (1, -1):
        capsule(sh, (0.072 * s, 0.262, 0.44), (0.072 * s, 0.262, 0.64), 0.036, 0.036, S(20), R(4), 'pack_trim', 'pack', mid=2, front=(0, 1, 0))
        capsule(sh, (0.072 * s, 0.262, 0.66), (0.072 * s, 0.262, 0.690), 0.013, 0.013, S(12), R(3), 'boot_trim', 'pack', mid=1, front=(0, 1, 0))
        ellipsoid(sh, (0.072 * s, 0.262, 0.698), (0.024, 0.006, 0.024), S(16), R(4), 'pack_accent', 'pack')
        # shoulder straps from the pack over the shoulders to the chest
        strap = [(0.105 * s, 0.10, 0.680), (0.107 * s, 0.07, 0.740), (0.106 * s, 0.0, 0.757), (0.105 * s, -0.06, 0.738),
                 (0.105 * s, -0.112, 0.690), (0.105 * s, -0.128, 0.640)]
        path_tube(sh, strap, 0.016, S(10), 'pack_trim', 'pack', flat=0.32, front=(1, 0, 0))
        pillbox(sh, (0.105 * s, -0.130, 0.636), (0.018, 0.014, 0.0055), S(10), 'metal', 'pack', axis_dir=(0, -1, 0), front=(0, 0, 1), p=3.0)
    # antenna with a tip light
    path_tube(sh, [(0.0, 0.215, 0.705), (0.0, 0.215, 0.80), (0.0, 0.215, 0.93)], 0.0055, S(8), 'metal', 'antenna')
    ellipsoid(sh, (0.0, 0.215, 0.945), (0.014, 0.014, 0.014), S(12), R(6), 'light_red', 'antenna')
    return sh


def build_hair(b):
    sh = Shape()
    S, R = b.seg, b.rings
    rng = np.random.default_rng(3)
    t = Shape()
    ellipsoid(t, HEAD_C + (0, 0.006, 0.014), (0.192, 0.185, 0.208), S(40), R(26), 'hair', 'hair')
    t.set_points(head_deform(t.points()))
    local = (t.points() - HEAD_C) / HEAD_R
    keep = []
    for f in t.faces:
        c = np.mean([local[i] for i in f], axis=0)
        front = max(0.0, -c[1])
        back = max(0.0, c[1])
        cut = 0.10 + 0.52 * front ** 1.3 - 0.45 * back
        keep.append(c[2] > cut)
    keep_idx = [i for i, k in enumerate(keep) if k]
    t.faces = [t.faces[i] for i in keep_idx]
    t.mats = [t.mats[i] for i in keep_idx]
    t.tags = [t.tags[i] for i in keep_idx]
    sh.merge(t)
    # short tufts for a soft, toy-like silhouette
    for i in range(14):
        ang = 2 * math.pi * i / 14 + rng.uniform(-0.1, 0.1)
        ring = 0.105 + 0.02 * rng.uniform()
        pos = HEAD_C + (0.165 * math.cos(ang) * 0.92, 0.160 * math.sin(ang) * 0.92 + 0.01, 0.135 + 0.045 * rng.uniform())
        if math.sin(ang) < -0.55:
            continue
        ellipsoid(sh, pos, (0.040, 0.040, 0.030 + 0.008 * rng.uniform()), S(12), R(6), 'hair', 'hair')
    for i in range(5):
        pos = HEAD_C + (rng.uniform(-0.08, 0.08), rng.uniform(-0.09, 0.07), 0.188 + 0.01 * rng.uniform())
        ellipsoid(sh, pos, (0.045, 0.045, 0.03), S(12), R(6), 'hair', 'hair')
    # a short fringe over the forehead
    for i in range(5):
        x = (i - 2) * 0.050
        ellipsoid(sh, (x, -0.150 + 0.012 * abs(i - 2), 1.105 - 0.004 * abs(i - 2)), (0.032, 0.026, 0.028), S(12), R(6), 'hair', 'hair')
    return sh


BUILDERS = {
    'body': build_body,
    'top_01_cosmonaut_suit': build_suit_top,
    'bottom_01_cosmonaut_suit': build_suit_bottom,
    'shoes_01_cosmonaut_boots': build_boots,
    'headwear_01_cosmonaut_dome': build_dome,
    'back_01_cosmonaut_backpack': build_backpack,
    'hair_03_short': build_hair,
}


# ---- skinning and scene assembly ---------------------------------------------------------------

def skin_shape(shape, band):
    """Weights per vertex by tag; joints a band drops hand their weight to the remap target."""
    rules = skin_rules()
    pts = shape.points()
    tags = np.array([t if t is not None else 'torso' for t in shape.vtags], dtype=object)
    weights = [None] * len(pts)
    remap = rigspec.remap_for(band)
    for tag in sorted(set(tags)):
        idx = np.nonzero(tags == tag)[0]
        allowed, prefer = rules[tag]
        if len(allowed) == 1:
            for i in idx:
                weights[i] = {allowed[0]: 1.0}
            continue
        w = rigspec.skin_points(pts[idx], allowed, prefer=prefer)
        for i, d in zip(idx, w):
            weights[i] = d
    return [rigspec.apply_remap(w, remap) for w in weights]


def make_object(name, shape, band, arm_obj, mats, parent, joint_names):
    mesh_mats = [mats[n] for n in sorted(set(shape.mats))]
    mesh = shapes.to_blender(bpy, name, shape, mesh_mats)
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


def build_character(bands=('lodH', 'lod0'), mats=None, suffix='', location=(0, 0, 0), nodes=NODES):
    """Create armature, Parts and every node in every band. Returns (armature, {band: [objects]}, stats)."""
    rigspec.check_spec()
    mats = mats or make_materials()
    arm = rigspec.build_armature(bpy, 'Armature' + suffix)
    arm.location = location
    parts = empty('Parts' + suffix)
    parts.location = location
    joint_names = rigspec.joint_names()
    objects = {band: [] for band in bands}
    stats = {}
    for node in nodes:
        holder = empty(node + suffix, parts)
        for band in bands:
            shape = BUILDERS[node](Builder(band))
            obj = make_object(f'{node}_{band}{suffix}', shape, band, arm, mats, holder, joint_names)
            objects[band].append(obj)
            stats[(node, band)] = (shape.triangles(), len(shape.points()))
    return arm, objects, stats


def main():
    from lib import cli, export, scene
    args = cli.parse_args(lambda parser: parser.add_argument('--out', required=True))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    scene.reset_scene()
    arm, objects, stats = build_character()
    for node in NODES:
        pts = BUILDERS[node](Builder('lodH')).points()
        print('BOUNDS', node, np.round(pts.min(axis=0), 3).tolist(), np.round(pts.max(axis=0), 3).tolist())
    for band in ('lodH', 'lod0'):
        total = sum(t for (node, b2), (t, _v) in stats.items() if b2 == band)
        print(f'TRIANGLES {band} {total}')
    export.export_glb(out_dir / 'cosmonaut.glb')
    print('COSMONAUT_OK', out_dir / 'cosmonaut.glb')


if __name__ == '__main__':
    main()
