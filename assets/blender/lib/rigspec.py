"""The shared humanoid rig: joint table, bind pose (A-pose), armature builder and skinning helpers.

Topology, LOD sets and remaps live in characters/humanoid_rig.json (read by Node too); the bind-pose
positions are computed here from the proportions below and the body spec (lib/bodies.py, `use_body`).
One joint table and one bind pose (A30) serve both bodies; only the joint positions follow the body.
Blender convention: Z up, the character faces -Y, its left side is +X (glTF export turns -Y into +Z).
"""

import json
import math
from pathlib import Path

import numpy as np

from . import bodies

RIG_JSON = Path(__file__).resolve().parents[1] / 'characters' / 'humanoid_rig.json'

# Proportions of the male Small Cosmonaut, metres. Bare body sole to crown = HEIGHT.
HEIGHT = 1.20
HIP_Z = 0.36
PELVIS_Z = 0.40
SPINE1_Z = 0.47
SPINE2_Z = 0.57
NECK_Z = 0.74
HEAD_Z = 0.80
HEAD_TOP = HEIGHT
HEAD_CENTER = (0.0, 0.0, 1.0)
SHOULDER_Z = 0.69
SHOULDER_X = 0.17  # the three body-dependent numbers are set by use_body (male values here)
CLAV_X = 0.05
BIND_POSE = 'A30'  # named bind pose; M1c-4 derives its one T-pose from it with one deterministic function
ARM_ANGLE = math.radians(30.0)  # A-pose: arms hang 30 degrees off the vertical
UPPER_ARM, FOREARM, HAND = 0.17, 0.15, 0.10
KNEE_Z = 0.20
ANKLE_Z = 0.075
LEG_X = 0.085
EYE_X, EYE_Y, EYE_Z = 0.050, -0.1533, 0.975  # eyeball centres of the male cosmonaut: the lid pivots follow the face


def use_body(name):
    """Select the body whose joint positions joint_positions() returns (lib/bodies.py); returns the previous name."""
    global SHOULDER_X, CLAV_X, LEG_X
    previous = bodies.use(name)
    spec = bodies.spec()
    SHOULDER_X, CLAV_X, LEG_X = spec['shoulder_x'], spec['clav_x'], spec['leg_x']
    return previous


def load_spec():
    return json.loads(RIG_JSON.read_text())


def _arm_dir(side):
    return np.array([side * math.sin(ARM_ANGLE), 0.0, -math.cos(ARM_ANGLE)])


def joint_positions():
    """name -> (head, tail) in metres, armature space, bind pose."""
    p = {}

    def put(name, head, tail):
        p[name] = (np.array(head, dtype=float), np.array(tail, dtype=float))

    put('j00_root', (0, 0, 0), (0, 0, 0.12))
    put('j01_pelvis', (0, 0, PELVIS_Z), (0, 0, SPINE1_Z))
    put('j02_spine1', (0, 0, SPINE1_Z), (0, 0, SPINE2_Z))
    put('j03_spine2', (0, 0, SPINE2_Z), (0, 0, NECK_Z))
    put('j04_neck', (0, 0, NECK_Z), (0, 0, HEAD_Z))
    put('j05_head', (0, 0, HEAD_Z), (0, 0, HEAD_TOP))

    for side, s in (('l', 1), ('r', -1)):
        num = {'l': 6, 'r': 10}[side]
        clav = np.array([CLAV_X * s, 0.0, SHOULDER_Z])
        sh = np.array([SHOULDER_X * s, 0.0, SHOULDER_Z])
        d = _arm_dir(s)
        elbow = sh + d * UPPER_ARM
        wrist = elbow + d * FOREARM
        tip = wrist + d * HAND
        put(f'j{num:02d}_clavicle_{side}', clav, sh)
        put(f'j{num + 1:02d}_upper_arm_{side}', sh, elbow)
        put(f'j{num + 2:02d}_forearm_{side}', elbow, wrist)
        put(f'j{num + 3:02d}_hand_{side}', wrist, tip)

        # fingers: along the arm direction, splayed in Y; palm faces the body (-s in X)
        across = np.array([0.0, 1.0, 0.0])
        inward = np.array([-s, 0.0, 0.0])
        base = 44 if side == 'l' else 54
        fingers = [  # name, Y offset, joint distances along the hand, offset toward the palm
            ('thumb', -0.032, 0.024, 0.048, 0.072, inward * 0.02),
            ('index', -0.021, 0.040, 0.066, 0.090, inward * 0.005),
            ('middle', -0.007, 0.042, 0.070, 0.096, inward * 0.005),
            ('ring', 0.007, 0.040, 0.066, 0.090, inward * 0.005),
            ('pinky', 0.021, 0.036, 0.057, 0.078, inward * 0.005),
        ]
        for i, (name, y, j1, j2, j3, off) in enumerate(fingers):
            root = wrist + across * y + off
            p1, p2, p3 = root + d * j1, root + d * j2, root + d * j3
            if name == 'thumb':  # the thumb angles forward (-Y) and out of the palm plane
                fwd = np.array([0.0, -0.45, 0.0])
                p1 = root + d * 0.020 + fwd * 0.03
                p2 = p1 + (d + fwd) * 0.028
                p3 = p2 + (d + fwd) * 0.026
            put(f'j{base + 2 * i:02d}_{name}_1_{side}', p1, p2)
            put(f'j{base + 2 * i + 1:02d}_{name}_2_{side}', p2, p3)

        leg = 14 if side == 'l' else 18
        hip = np.array([LEG_X * s, 0.0, HIP_Z])
        knee = np.array([(LEG_X + 0.005) * s, 0.0, KNEE_Z])
        ankle = np.array([(LEG_X + 0.005) * s, 0.0, ANKLE_Z])
        ball = np.array([(LEG_X + 0.005) * s, -0.105, 0.032])
        toe_tip = np.array([(LEG_X + 0.005) * s, -0.165, 0.022])
        put(f'j{leg:02d}_thigh_{side}', hip, knee)
        put(f'j{leg + 1:02d}_shin_{side}', knee, ankle)
        put(f'j{leg + 2:02d}_foot_{side}', ankle, ball)
        put(f'j{leg + 3:02d}_toe_{side}', ball, toe_tip)

        lid = 22 if side == 'l' else 24
        eye = np.array([EYE_X * s, EYE_Y, EYE_Z])
        put(f'j{lid:02d}_lid_up_{side}', eye, eye + (0, -0.02, 0.004))
        put(f'j{lid + 1:02d}_lid_lo_{side}', eye, eye + (0, -0.02, -0.004))

        ear = 26 if side == 'l' else 28
        put(f'j{ear:02d}_ear_{side}1', (0.09 * s, 0.0, 1.15), (0.125 * s, 0.0, 1.235))
        put(f'j{ear + 1:02d}_ear_{side}2', (0.125 * s, 0.0, 1.235), (0.155 * s, 0.0, 1.31))

    for i in range(4):
        put(f'j{30 + i}_tail_{i + 1}', (0, 0.09 + 0.08 * i, 0.36 - 0.01 * i), (0, 0.17 + 0.08 * i, 0.35 - 0.01 * i))
    hair = [(0, 0.15, 1.10), (0, 0.20, 1.02), (0, 0.22, 0.93), (0, 0.22, 0.85)]
    for i in range(3):
        put(f'j{34 + i}_hairtail_{i + 1}', hair[i], hair[i + 1])
    put('j37_skirt_fl', (0.09, -0.10, 0.40), (0.10, -0.12, 0.22))
    put('j38_skirt_fr', (-0.09, -0.10, 0.40), (-0.10, -0.12, 0.22))
    put('j39_skirt_bl', (0.09, 0.10, 0.40), (0.10, 0.12, 0.22))
    put('j40_skirt_br', (-0.09, 0.10, 0.40), (-0.10, 0.12, 0.22))
    put('j41_antenna_1', (0, 0.20, 0.66), (0, 0.20, 0.78))
    put('j42_antenna_2', (0, 0.20, 0.78), (0, 0.20, 0.92))
    put('j43_cape', (0, 0.13, 0.72), (0, 0.17, 0.40))
    return p


def _resolve_names(spec, positions):
    """Positions are keyed by the exact joint names of the spec; fail loudly on any mismatch."""
    names = [j['name'] for j in spec['joints']]
    missing = [n for n in names if n not in positions]
    extra = [n for n in positions if n not in names]
    if missing or extra:
        raise SystemExit(f'rig positions do not match the table: missing {missing}, extra {extra}')
    return names


def build_armature(bpy, name='Armature'):
    """Create the armature object with every joint of the table in its bind pose."""
    spec = load_spec()
    positions = joint_positions()
    _resolve_names(spec, positions)
    data = bpy.data.armatures.new(name)
    obj = bpy.data.objects.new(name, data)
    bpy.context.scene.collection.objects.link(obj)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode='EDIT')
    bones = {}
    for joint in spec['joints']:
        head, tail = positions[joint['name']]
        if np.linalg.norm(tail - head) < 0.01:
            raise SystemExit(f'joint {joint["name"]} is shorter than 1 cm')
        bone = data.edit_bones.new(joint['name'])
        bone.head, bone.tail = tuple(head), tuple(tail)
        if joint['parent']:
            bone.parent = bones[joint['parent']]
        bones[joint['name']] = bone
    bpy.ops.object.mode_set(mode='OBJECT')
    return obj


def joint_names():
    return [j['name'] for j in load_spec()['joints']]


def remap_for(band):
    """joint -> kept joint for a band; empty for the bands that keep all 64."""
    return dict(load_spec()['remap'].get(band, {}))


def kept_joints(band):
    spec = load_spec()
    return spec['lods'].get(band) or [j['name'] for j in spec['joints']]


def check_spec():
    """Structural self-check of the table (also covered by the Node tests)."""
    spec = load_spec()
    assert spec['bindPose'] == BIND_POSE and round(math.degrees(ARM_ANGLE)) == 30
    names = [j['name'] for j in spec['joints']]
    assert len(names) == 64 and names == sorted(names) and len(set(names)) == 64
    seen = set()
    for joint in spec['joints']:
        assert joint['parent'] is None or joint['parent'] in seen, joint
        seen.add(joint['name'])
    for band, limit in (('lod1', 40), ('lod2', 25)):
        kept = spec['lods'][band]
        assert len(kept) <= limit and kept == [n for n in names if n in set(kept)]
        remap = spec['remap'][band]
        assert set(remap) == set(names) - set(kept), band
        assert all(target in kept for target in remap.values()), band


# ---- skinning ---------------------------------------------------------------------------------

def _segment_distance(points, head, tail):
    axis = tail - head
    length2 = float(axis @ axis)
    t = np.clip(((points - head) @ axis) / length2, 0.0, 1.0)
    closest = head + t[:, None] * axis
    return np.linalg.norm(points - closest, axis=1)


def skin_points(points, allowed, power=4.0, softness=0.014, limit=4, prefer=None):
    """Per-vertex weights (list of dicts joint -> weight) from the distance to the allowed bones.

    `prefer` maps joint name -> multiplier for regions where one bone must dominate.
    """
    positions = joint_positions()
    dist = np.stack([_segment_distance(points, *positions[n]) for n in allowed], axis=1)
    w = 1.0 / (dist + softness) ** power
    if prefer:
        for i, n in enumerate(allowed):
            w[:, i] *= prefer.get(n, 1.0)
    result = []
    for row in w:
        order = np.argsort(-row, kind='stable')[:limit]
        chosen = row[order]
        chosen = chosen / chosen.sum()
        out = {}
        for idx, value in zip(order, chosen):
            if value > 1e-4:
                out[allowed[idx]] = float(value)
        total = sum(out.values())
        result.append({k: v / total for k, v in out.items()})
    return result


def apply_remap(weights, remap):
    out = {}
    for joint, value in weights.items():
        target = remap.get(joint, joint)
        out[target] = out.get(target, 0.0) + value
    return out
