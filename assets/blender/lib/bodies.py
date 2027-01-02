"""The body specs of the Small Cosmonaut: one shared rig and head, two bodies (plan 5.3).

Everything a body changes is a named number here; the builders read it through `spec()` and the rig through
`rigspec.use_body`. The male table is the M1c-1 set, unchanged, so the male pack stays byte-identical: every male
factor is exactly 1.0 (or 0.0 for an offset), and a product or sum with it returns the same float.
"""

import numpy as np

# z, half width, half depth of the bare torso; the top closes into the neck
TORSO_MALE = [
    (0.335, 0.0, 0.0), (0.345, 0.075, 0.056), (0.385, 0.130, 0.056), (0.40, 0.138, 0.058), (0.425, 0.145, 0.060),
    (0.445, 0.142, 0.076), (0.47, 0.138, 0.092), (0.50, 0.135, 0.100), (0.60, 0.145, 0.108), (0.68, 0.152, 0.106),
    (0.722, 0.125, 0.090), (0.738, 0.066, 0.058), (0.745, 0.0, 0.0),
]
# Female: the same rows (so the same loft stations), narrower shoulders and waist, wider hips, a softer chest.
_FEMALE_A_W = (1.0, 1.06, 1.06, 1.06, 1.06, 0.94, 0.90, 0.90, 0.92, 0.89, 0.90, 0.95, 1.0)
_FEMALE_A_D = (1.0, 0.92, 0.92, 0.92, 0.95, 1.0, 1.0, 1.0, 1.05, 1.03, 1.0, 1.0, 1.0)
TORSO_FEMALE_A = [(z, round(w * kw, 4), round(d * kd, 4)) for (z, w, d), kw, kd in zip(TORSO_MALE, _FEMALE_A_W, _FEMALE_A_D)]
# B: shoulder line -14 %, waist -13 %, hips +8 %, chest depth as A; the crotch rows are shallower with the thinner thighs.
_FEMALE_W = (1.0, 1.08, 1.08, 1.08, 1.08, 0.95, 0.87, 0.87, 0.90, 0.86, 0.87, 0.93, 1.0)
_FEMALE_D = (1.0, 0.88, 0.88, 0.88, 0.92, 1.0, 1.0, 1.0, 1.05, 1.03, 1.0, 1.0, 1.0)
TORSO_FEMALE = [(z, round(w * kw, 4), round(d * kd, 4)) for (z, w, d), kw, kd in zip(TORSO_MALE, _FEMALE_W, _FEMALE_D)]

BODIES = {
    'male': dict(name='male', appearance_bit=0, shoulder_x=0.17, clav_x=0.05, leg_x=0.085, limb=(1.0, 1.0, 1.0), pack_x=1.0, belt_dz=0.0, belt_fit=False,
                 torso=TORSO_MALE),
    'female_a': dict(name='female_a', appearance_bit=1, shoulder_x=0.153, clav_x=0.045, leg_x=0.089, limb=(0.94, 0.94, 0.94), pack_x=1.0, belt_dz=0.0, belt_fit=False,
                   torso=TORSO_FEMALE_A),
    'female': dict(name='female', appearance_bit=1, shoulder_x=0.146, clav_x=0.043, leg_x=0.089,
                   limb=(0.88, 0.92, 0.97), pack_x=0.92, belt_dz=0.012, belt_fit=True, torso=TORSO_FEMALE),
}

_current = 'male'


def use(name):
    """Select the body every builder and the rig read from now on; returns the previous name."""
    global _current
    if name not in BODIES:
        raise SystemExit(f'unknown body "{name}"; bodies: {", ".join(BODIES)}')
    previous, _current = _current, name
    return previous


def spec():
    return BODIES[_current]


def torso_ratio(z):
    """Half width of the current body's torso over the male's at height z (exactly 1.0 for the male)."""
    zs = [t[0] for t in TORSO_MALE]
    here = float(np.interp(z, zs, [t[1] for t in spec()['torso']]))
    male = float(np.interp(z, zs, [t[1] for t in TORSO_MALE]))
    return here / male
