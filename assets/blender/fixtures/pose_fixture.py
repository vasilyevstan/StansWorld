"""E1 fixture: a tiny rig whose Blender depsgraph result is the oracle for the TypeScript pose evaluator.

The rig has a ROLLED bone, rotation and translation keys, one LINEAR and one STEP clip and a few dozen
skinned vertices. The script exports a GLB with the real export options, evaluates every vertex through
the depsgraph at each listed frame (Blender Z-up converted to glTF Y-up) and writes one JSON file:
{"glb": base64, "clips": {name: {"frames": [...], "vertices": {frame: [[x, y, z], ...]}}}}.

Key rotations stay small (about 10 degrees between keys) because Blender interpolates quaternion
components and normalises while the client slerps; the two agree to well under 0.1 mm there.

Run: Blender -b --factory-startup --python-exit-code 1 -P pose_fixture.py -- --out <fixture.json>
"""

import base64
import json
import math
import sys
import tempfile
from pathlib import Path

import bpy
from mathutils import Euler, Vector

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib import cli, export, scene  # noqa: E402

# name, parent, head, tail (Z up, metres), roll in radians
JOINTS = [
    ('j00_root', None, (0.0, 0.0, 0.0), (0.0, 0.0, 0.2), 0.0),
    ('j01_pelvis', 'j00_root', (0.0, 0.0, 0.5), (0.0, 0.0, 0.7), 0.0),
    ('j02_spine1', 'j01_pelvis', (0.0, 0.0, 0.7), (0.05, 0.0, 1.0), 0.6),
    ('j05_head', 'j02_spine1', (0.05, 0.0, 1.0), (0.05, 0.1, 1.3), -0.9),
]
FRAMES = [0, 3, 6, 9, 12]
VERTEX_DECIMALS = 5


def build_rig():
    blank = scene.reset_scene()
    blank.render.fps = 30
    blank.frame_start = 0
    blank.frame_end = 12
    data = bpy.data.armatures.new('Armature')
    rig = bpy.data.objects.new('Armature', data)
    bpy.context.scene.collection.objects.link(rig)
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode='EDIT')
    for name, parent, head, tail, roll in JOINTS:
        bone = data.edit_bones.new(name)
        bone.head, bone.tail, bone.roll = head, tail, roll
        if parent:
            bone.parent = data.edit_bones[parent]
    bpy.ops.object.mode_set(mode='OBJECT')
    return rig


def build_mesh(rig):
    mesh = bpy.data.meshes.new('body_lod0')
    vertices, faces = [], []
    rings = 9
    for ring in range(rings):
        z = 0.55 + 0.85 * ring / (rings - 1)
        for k in range(4):
            angle = math.pi / 2 * k
            vertices.append((0.08 * math.cos(angle) + 0.02 * ring, 0.08 * math.sin(angle), z))
    for ring in range(rings - 1):
        for k in range(4):
            a, b = ring * 4 + k, ring * 4 + (k + 1) % 4
            faces.append((a, b, b + 4, a + 4))
    mesh.from_pydata(vertices, [], faces)
    obj = bpy.data.objects.new('body_lod0', mesh)
    bpy.context.scene.collection.objects.link(obj)
    groups = [obj.vertex_groups.new(name=name) for name, *_rest in JOINTS]
    for index, (x, y, z) in enumerate(vertices):
        # Weights blend two neighbouring joints along the height.
        t = (z - 0.55) / 0.85 * 2.0
        lower = min(int(t), 2)
        share = min(max(t - lower, 0.0), 1.0)
        groups[lower + 1].add([index], 1.0 - share, 'REPLACE')
        groups[lower + 2 if lower + 2 < len(groups) else lower + 1].add([index], share, 'ADD')
    obj.parent = rig
    modifier = obj.modifiers.new('Armature', 'ARMATURE')
    modifier.object = rig
    return obj


def key_clip(rig, name, interpolation, rotations, translation):
    """rotations: {bone: [(frame, (x, y, z) degrees)]}; translation: [(frame, (x, y, z) metres)] on the pelvis."""
    action = bpy.data.actions.new(name)
    action.use_fake_user = True
    rig.animation_data_create().action = action
    for bone in rig.pose.bones:
        bone.rotation_mode = 'QUATERNION'
    for bone_name, keys in rotations.items():
        bone = rig.pose.bones[bone_name]
        for frame, degrees in keys:
            bone.rotation_quaternion = Euler([math.radians(v) for v in degrees]).to_quaternion()
            bone.keyframe_insert('rotation_quaternion', frame=frame)
    for frame, offset in translation:
        bone = rig.pose.bones['j01_pelvis']
        bone.location = offset
        bone.keyframe_insert('location', frame=frame)
    for layer in action.layers:
        for strip in layer.strips:
            for channelbag in strip.channelbags:
                for fcurve in channelbag.fcurves:
                    for point in fcurve.keyframe_points:
                        point.interpolation = interpolation
    for bone in rig.pose.bones:
        bone.rotation_quaternion = (1, 0, 0, 0)
        bone.location = (0, 0, 0)
    return action


def evaluate(rig, obj, action):
    # Channels a clip does not key keep whatever the last evaluated clip left, so start from the rest pose.
    for bone in rig.pose.bones:
        bone.rotation_quaternion = (1, 0, 0, 0)
        bone.location = (0, 0, 0)
    rig.animation_data.action = action
    result = {}
    graph = bpy.context.evaluated_depsgraph_get()
    for frame in FRAMES:
        bpy.context.scene.frame_set(frame)
        graph = bpy.context.evaluated_depsgraph_get()
        evaluated = obj.evaluated_get(graph)
        mesh = evaluated.to_mesh()
        result[str(frame)] = [
            [round(v, VERTEX_DECIMALS) for v in (p.co.x, p.co.z, -p.co.y)] for p in mesh.vertices
        ]
        evaluated.to_mesh_clear()
    return result


def main():
    args = cli.parse_args(lambda parser: parser.add_argument('--out', required=True))
    rig = build_rig()
    obj = build_mesh(rig)
    linear = key_clip(
        rig,
        'linear',
        'LINEAR',
        {
            'j02_spine1': [(0, (0, 0, 0)), (6, (8, 3, 0)), (12, (0, -6, 4))],
            'j05_head': [(0, (0, 0, 0)), (6, (0, 6, 9)), (12, (-5, 0, 0))],
        },
        [(0, (0, 0, 0)), (6, (0.03, 0.0, 0.02)), (12, (0, 0.02, 0))],
    )
    step = key_clip(
        rig,
        'step',
        'CONSTANT',
        {'j02_spine1': [(0, (0, 0, 0)), (6, (0, 9, 0)), (12, (6, 0, 0))]},
        [(0, (0, 0, 0)), (9, (0.0, 0.04, 0.0))],
    )
    for a in (linear, step):
        a.use_fake_user = True
    rig.animation_data.action = None
    with tempfile.TemporaryDirectory(dir=str(Path(args.out).parent)) as folder:
        glb = Path(folder) / 'fixture.glb'
        export.export_glb(glb)
        encoded = base64.b64encode(glb.read_bytes()).decode('ascii')
    clips = {}
    for name, action in (('linear', linear), ('step', step)):
        clips[name] = {'frames': FRAMES, 'vertices': evaluate(rig, obj, action)}
    rest = [[round(v, VERTEX_DECIMALS) for v in (p.co.x, p.co.z, -p.co.y)] for p in obj.data.vertices]
    payload = {'glb': encoded, 'rest': rest, 'clips': clips}
    Path(args.out).write_text(json.dumps(payload, separators=(',', ':')) + '\n')


main()
