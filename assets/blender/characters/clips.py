"""The four clips of the cosmonaut (idle, lie_down, sleep, get_up) and its lying pose, authored as Blender actions.

Deterministic: fixed tables, no clock, no random. 30 fps, every key on a whole frame from frame 0, every key LINEAR,
rotation tracks on rig joints plus one translation track on j01_pelvis (the only root motion); j00_root stays put.

Poses are written as deltas from the bind pose in the character's own axes (Blender convention: X left, Y back, Z up,
the character faces -Y), each joint relative to its parent's already-posed frame, as rotation vectors in degrees
(the direction is the axis, the length the angle) about the joint head. `bone_space` turns a delta into the bone-local
quaternion Blender keys; scaling a vector scales the angle, so a transition is a straight path from the bind pose.

The lying pose (P4): left side down, head toward +X, face -Y, pelvis over the origin. It is one function of the
sleep loop's frame 0 (`lying_pose`), and the pelvis height of every frame is solved from the posed lod0 mesh so the
lowest vertex touches the floor.
"""

import math

import bpy
import numpy as np
from mathutils import Matrix, Vector

from lib import lids, rigspec

FPS = 30
FRAMES = {'idle': 120, 'lie_down': 45, 'sleep': 150, 'get_up': 45}
LOOP_KEY_STEP = 3  # frames between keys of the breathing loops
BREATH_SECONDS = {'idle': 2.0, 'sleep': 5.0}  # one breath each; the 4 s idle loop holds two breaths
BLINK = ((64, 0.0), (66, 0.6), (68, 1.0), (70, 0.5), (72, 0.0))  # (frame, closing amount) of the one idle blink
PELVIS = 'j01_pelvis'
LID_JOINTS = {'up_l': 'j22_lid_up_l', 'lo_l': 'j23_lid_lo_l', 'up_r': 'j24_lid_up_r', 'lo_r': 'j25_lid_lo_r'}

def aim(joint, target):
    """Rotation vector (degrees) that turns a joint's bind direction onto `target` by the shortest arc."""
    head, tail = rigspec.joint_positions()[joint]
    source = (tail - head) / np.linalg.norm(tail - head)
    target = np.array(target, dtype=float)
    target /= np.linalg.norm(target)
    axis = np.cross(source, target)
    sine = float(np.linalg.norm(axis))
    angle = math.degrees(math.atan2(sine, float(source @ target)))
    return tuple(float(v) for v in axis / sine * angle)


# The lying pose as deltas from the bind pose (rotation-vector degrees). The pelvis turns 90 degrees about Y: the
# character's up axis goes to +X (head toward +X) and its left side goes down. Limbs are aimed in the character's
# own axes: -Y is forward, -Z toward the feet.
LYING = {
    'j01_pelvis': (0.0, 90.0, 0.0),
    'j02_spine1': (6.0, 0.0, 0.0),
    'j03_spine2': (8.0, 0.0, 0.0),
    'j04_neck': (0.0, -2.0, 0.0),
    'j05_head': (0.0, 3.0, 0.0),
    'j07_upper_arm_l': aim('j07_upper_arm_l', (0.0, -0.95, -0.31)),
    'j08_forearm_l': (-25.0, 0.0, 0.0),
    'j11_upper_arm_r': aim('j11_upper_arm_r', (0.0, -0.2, -0.98)),
    'j12_forearm_r': (-70.0, 0.0, 0.0),
    'j14_thigh_l': aim('j14_thigh_l', (0.15, -0.55, -0.82)),
    'j15_shin_l': (55.0, 0.0, 0.0),
    'j18_thigh_r': aim('j18_thigh_r', (-0.05, -0.75, -0.66)),
    'j19_shin_r': (65.0, 0.0, 0.0),
}
# Extra bend of the knees and the lean a falling or rising body shows half way (rotation-vector degrees).
MIDWAY = {
    'j14_thigh_l': (-28.0, 0.0, 0.0),
    'j15_shin_l': (40.0, 0.0, 0.0),
    'j18_thigh_r': (-28.0, 0.0, 0.0),
    'j19_shin_r': (40.0, 0.0, 0.0),
    'j02_spine1': (10.0, 0.0, 0.0),
    'j03_spine2': (10.0, 0.0, 0.0),
    'j05_head': (-8.0, 0.0, 0.0),
    'j07_upper_arm_l': (-20.0, 0.0, 0.0),
    'j11_upper_arm_r': (-20.0, 0.0, 0.0),
}
SLEEP_JOINTS = tuple(LYING) + ('j06_clavicle_l', 'j10_clavicle_r')
IDLE_JOINTS = ('j02_spine1', 'j03_spine2', 'j05_head', 'j06_clavicle_l', 'j10_clavicle_r', 'j07_upper_arm_l', 'j11_upper_arm_r')
BREATH = {  # peak delta of one breath per joint, rotation-vector degrees, for idle and sleep
    'idle': {'j02_spine1': (1.0, 0, 0), 'j03_spine2': (1.6, 0, 0), 'j06_clavicle_l': (0, 0, 1.0), 'j10_clavicle_r': (0, 0, -1.0)},
    'sleep': {'j02_spine1': (0.4, 0, 0), 'j03_spine2': (0.7, 0, 0), 'j06_clavicle_l': (0, 0, 0.4), 'j10_clavicle_r': (0, 0, -0.4)},
}
SWAY = {  # idle only: slow drift of head and arms (sine of the loop phase), degrees
    'j05_head': (0.0, 1.2, 0.0),
    'j07_upper_arm_l': (1.0, 0, 0),
    'j11_upper_arm_r': (-1.0, 0, 0),
}


def smoothstep(x):
    x = min(1.0, max(0.0, x))
    return x * x * (3.0 - 2.0 * x)


def add(a, b, k=1.0):
    return tuple(x + k * y for x, y in zip(a, b))


def lying_pose():
    """Joint -> rotation vector (degrees) of the sleep loop's frame 0 (the lying pose, breath at its low point)."""
    return {joint: tuple(v) for joint, v in LYING.items()}


def breath_phase(clip, frame):
    return 0.5 - 0.5 * math.cos(2.0 * math.pi * frame / FPS / BREATH_SECONDS[clip])


def loop_pose(clip, frame):
    """(joint -> rotation vector (degrees), closing amount) of a frame of `idle` or `sleep`."""
    pose = lying_pose() if clip == 'sleep' else {}
    b = breath_phase(clip, frame)
    for joint, delta in BREATH[clip].items():
        pose[joint] = add(pose.get(joint, (0.0, 0.0, 0.0)), delta, b)
    if clip == 'idle':
        turn = math.sin(2.0 * math.pi * frame / FPS / (FRAMES['idle'] / FPS))
        for joint, delta in SWAY.items():
            pose[joint] = add(pose.get(joint, (0.0, 0.0, 0.0)), delta, turn)
        alpha = dict(BLINK).get(frame, 0.0)
    else:
        alpha = 1.0
    return pose, alpha


def transition_pose(s):
    """Pose at s in [0, 1]: 0 is the first pose of idle, 1 the first pose of sleep."""
    fall = smoothstep(s)
    pelvis_turn = smoothstep((s - 0.25) / 0.75)
    bump = math.sin(math.pi * s) ** 2
    lying = lying_pose()
    pose = {}
    for joint in set(lying) | set(MIDWAY):
        target = lying.get(joint, (0.0, 0.0, 0.0))
        k = pelvis_turn if joint == PELVIS else fall
        value = tuple(k * v for v in target)
        if joint in MIDWAY:
            value = add(value, MIDWAY[joint], bump)
        pose[joint] = value
    return pose


def transition_alpha(clip, s):
    return smoothstep((s - 0.15) / 0.5) if clip == 'lie_down' else smoothstep((s - 0.5) / 0.5)


def clip_frames(clip):
    """Frames that carry a key, in increasing order."""
    last = FRAMES[clip]
    if clip in ('lie_down', 'get_up'):
        return list(range(0, last + 1, LOOP_KEY_STEP))
    if clip == 'idle':
        return sorted(set(range(0, last + 1, 4)) | {f for f, _a in BLINK} | {last})
    return sorted(set(range(0, last + 1, LOOP_KEY_STEP)) | {last})


def pose_of(clip, frame):
    """(joint -> rotation vector (degrees), closing amount) of a frame of a clip; the last frame of a loop is its first."""
    if clip in ('idle', 'sleep'):
        return loop_pose(clip, frame % FRAMES[clip])
    u = frame / FRAMES[clip]
    s = u if clip == 'lie_down' else 1.0 - u
    return transition_pose(s), transition_alpha(clip, s)


def rest_rotations(arm):
    return {bone.name: np.array(bone.matrix_local.to_3x3()) for bone in arm.data.bones}


def bone_space(rest, joint, degrees):
    """The bone-local quaternion of a delta given in the character's axes."""
    axis = np.array(degrees, dtype=float)
    angle = float(np.linalg.norm(axis))
    delta = np.eye(3) if angle < 1e-12 else np.array(Matrix.Rotation(math.radians(angle), 3, axis / angle))
    local = rest[joint].T @ delta @ rest[joint]
    return Matrix(local.tolist()).to_quaternion()


def joint_deltas(clip, frame, lid_joints=LID_JOINTS):
    """Joint -> rotation vector (degrees) of every keyed joint at a frame, lids included."""
    pose, alpha = pose_of(clip, frame)
    upper, lower = lids.lid_angles(alpha)
    full = {joint: pose.get(joint, (0.0, 0.0, 0.0)) for joint in keyed_joints(clip)}
    for side in ('l', 'r'):
        full[lid_joints[f'up_{side}']] = (upper, 0.0, 0.0)
        full[lid_joints[f'lo_{side}']] = (-lower, 0.0, 0.0)
    return full


def keyed_joints(clip):
    if clip == 'idle':
        return tuple(IDLE_JOINTS)
    return SLEEP_JOINTS


def all_joints(clip):
    return keyed_joints(clip) + tuple(LID_JOINTS.values())


def set_fps():
    bpy.context.scene.render.fps = FPS
    bpy.context.scene.render.fps_base = 1.0


def lid_frames(clip):
    """Frames where a lid track needs a key: both ends and every frame whose closing amount is not a straight line."""
    frames = clip_frames(clip)
    alpha = {f: pose_of(clip, f)[1] for f in range(FRAMES[clip] + 1)}
    keep = {frames[0], frames[-1]}
    for frame in frames[1:-1]:
        before = max(f for f in frames if f < frame)
        after = min(f for f in frames if f > frame)
        line = alpha[before] + (alpha[after] - alpha[before]) * (frame - before) / (after - before)
        if abs(alpha[frame] - line) > 1e-9:
            keep.add(frame)
    return sorted(keep)


def key_rotations(arm, clip, rest):
    bones = arm.pose.bones
    previous = {}
    lid_keys = set(lid_frames(clip))
    for frame in clip_frames(clip):
        for joint, degrees in joint_deltas(clip, frame).items():
            if joint in LID_JOINTS.values() and frame not in lid_keys:
                continue
            q = bone_space(rest, joint, degrees)
            if joint in previous and previous[joint].dot(q) < 0.0:
                q.negate()  # the short way round between keys
            previous[joint] = q
            bones[joint].rotation_quaternion = q
            bones[joint].keyframe_insert('rotation_quaternion', frame=frame)


def reset_pose(arm):
    for bone in arm.pose.bones:
        bone.rotation_mode = 'QUATERNION'
        bone.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        bone.location = (0.0, 0.0, 0.0)


def lowest_vertex(objects, depsgraph):
    """Lowest world z of the posed meshes, and the name of the object that holds it."""
    best, name = math.inf, ''
    for obj in objects:
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        co = np.empty(len(mesh.vertices) * 3)
        mesh.vertices.foreach_get('co', co)
        evaluated.to_mesh_clear()
        co = co.reshape(-1, 3)
        world = np.array(obj.matrix_world)
        z = co @ world[2, :3] + world[2, 3]
        low = float(z.min())
        if low < best:
            best, name = low, obj.name
    return best, name


def solve_pelvis_height(arm, clip, objects, rest, frames):
    """Pelvis z offset (metres) per frame so the lowest vertex of the posed meshes is at 0."""
    scene = bpy.context.scene
    offsets = {}
    for frame in frames:
        scene.frame_set(frame)
        low, _name = lowest_vertex(objects, bpy.context.evaluated_depsgraph_get())
        offsets[frame] = -low
    return offsets


def key_translation(arm, offsets, rest):
    bone = arm.pose.bones[PELVIS]
    for frame, z in offsets.items():
        local = rest[PELVIS].T @ np.array([0.0, 0.0, z])
        bone.location = Vector(local.tolist())
        bone.keyframe_insert('location', frame=frame)


def finish_action(action):
    for layer in action.layers:
        for strip in layer.strips:
            for channelbag in strip.channelbags:
                for fcurve in channelbag.fcurves:
                    for point in fcurve.keyframe_points:
                        point.interpolation = 'LINEAR'


def author(arm, objects):
    """Author the clips on the armature (fake user, none left assigned). Returns {clip: {frame: pelvis z}}."""
    set_fps()
    for name in FRAMES:
        if name in bpy.data.actions:
            bpy.data.actions.remove(bpy.data.actions[name])
    scene = bpy.context.scene
    rest = rest_rotations(arm)
    drops = {}
    arm.animation_data_create()
    for clip in FRAMES:
        reset_pose(arm)
        action = bpy.data.actions.new(clip)
        action.use_fake_user = True
        arm.animation_data.action = action
        scene.frame_start, scene.frame_end = 0, FRAMES[clip]
        key_rotations(arm, clip, rest)
        finish_action(action)
        if clip == 'idle':
            drops[clip] = {}
            continue
        frames = list(range(0, FRAMES[clip] + 1)) if clip != 'sleep' else clip_frames(clip)
        reset_pose(arm)
        drops[clip] = solve_pelvis_height(arm, clip, objects, rest, frames)
        standing = {'lie_down': 0, 'get_up': FRAMES['get_up']}.get(clip)
        if standing is not None:
            drops[clip][standing] = 0.0  # the standing pose is idle's first pose, which has no pelvis track
        key_translation(arm, drops[clip], rest)
        finish_action(action)
    arm.animation_data.action = None
    reset_pose(arm)
    return drops


def use_clip(arm, clip, frame):
    """Pose the armature as a frame of a clip (for renders and measurements)."""
    reset_pose(arm)
    arm.animation_data.action = bpy.data.actions[clip]
    bpy.context.scene.frame_set(frame)
