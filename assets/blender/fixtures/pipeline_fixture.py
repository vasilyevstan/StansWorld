"""Pipeline fixture: a tiny rigged, animated doll that exercises the whole asset chain.

It follows the real glTF conventions (see docs/ART.md): an armature of `jNN_name` joints, a `Parts`
group whose children are catalog nodes, each with one skinned mesh per LOD band named
`<node>_lodN`, named materials without textures (the Node optimiser binds the maps listed in
`<pack>.materials.json`), per-LOD joint remaps and two animation actions.

Run: Blender -b --factory-startup --python-exit-code 1 -P pipeline_fixture.py -- --out <stage dir>
"""

import json
import math
import sys
from pathlib import Path

import bmesh
import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lib import cli, export, png, scene  # noqa: E402

# name, parent, head, tail (armature space, metres, Z up)
JOINTS = [
    ('j00_root', None, (0.0, 0.0, 0.30), (0.0, 0.0, 0.45)),
    ('j01_spine', 'j00_root', (0.0, 0.0, 0.45), (0.0, 0.0, 0.85)),
    ('j02_head', 'j01_spine', (0.0, 0.0, 0.85), (0.0, 0.0, 1.20)),
    ('j03_arm_l', 'j01_spine', (0.15, 0.0, 0.80), (0.40, 0.0, 0.80)),
    ('j04_arm_r', 'j01_spine', (-0.15, 0.0, 0.80), (-0.40, 0.0, 0.80)),
]
JOINT_INDEX = {name: i for i, (name, *_rest) in enumerate(JOINTS)}

# Joints removed from the skin at a lower LOD hand their weight to the named parent.
LOD_REMAP = {
    'lod0': {},
    'lod1': {'j04_arm_r': 'j01_spine'},
    'lod2': {'j03_arm_l': 'j01_spine', 'j04_arm_r': 'j01_spine'},
}
LOD_SEGMENTS = {'lod0': 16, 'lod1': 8, 'lod2': 6}

# One shared atlas: each part owns a quadrant of the UV square (u0, v0, size).
ATLAS_REGION = {
    'body': (0.0, 0.5, 0.5),
    'top_01_fixture_vest': (0.5, 0.5, 0.5),
    'headwear_01_fixture_cap': (0.0, 0.0, 0.5),
}

# Revolve profiles of (radius, z); the first and last radius are 0 so every part is closed.
PROFILES = {
    'body': [(0.0, 0.30), (0.13, 0.32), (0.15, 0.55), (0.13, 0.85), (0.06, 0.88), (0.07, 0.92),
             (0.13, 1.00), (0.15, 1.10), (0.09, 1.20), (0.0, 1.22)],
    'top_01_fixture_vest': [(0.0, 0.40), (0.17, 0.42), (0.18, 0.60), (0.16, 0.82), (0.0, 0.84)],
    'headwear_01_fixture_cap': [(0.0, 1.00), (0.17, 1.02), (0.19, 1.10), (0.14, 1.24), (0.0, 1.27)],
}
MATERIALS = {
    'body': 'mat_body',
    'top_01_fixture_vest': 'mat_trim',
    'headwear_01_fixture_cap': 'mat_body',
}
MAP_SIZE = 128


def build_armature():
    data = bpy.data.armatures.new('Armature')
    obj = bpy.data.objects.new('Armature', data)
    bpy.context.scene.collection.objects.link(obj)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode='EDIT')
    bones = {}
    for name, parent, head, tail in JOINTS:
        bone = data.edit_bones.new(name)
        bone.head, bone.tail = head, tail
        if parent:
            bone.parent = bones[parent]
        bones[name] = bone
    bpy.ops.object.mode_set(mode='OBJECT')
    return obj


def skin_weights(z):
    """Blend root, spine and head by height; returns a dict of joint name -> weight."""
    w_root = min(1.0, max(0.0, (0.55 - z) / 0.15))
    w_head = min(1.0, max(0.0, (z - 0.75) / 0.15))
    return {'j00_root': w_root, 'j02_head': w_head, 'j01_spine': 1.0 - w_root - w_head}


def arm_weights(x, z):
    """Vertices of the body that lie out on an arm follow the arm joint."""
    weights = skin_weights(z)
    if abs(x) > 0.2:
        joint = 'j03_arm_l' if x > 0 else 'j04_arm_r'
        return {joint: 1.0}
    return weights


def revolve(name, profile, segments):
    bm = bmesh.new()
    rings = []
    for radius, z in profile:
        if radius == 0.0:
            rings.append([bm.verts.new((0.0, 0.0, z))])
        else:
            rings.append([
                bm.verts.new((radius * math.cos(2 * math.pi * i / segments),
                              radius * math.sin(2 * math.pi * i / segments), z))
                for i in range(segments)
            ])
    for low, high in zip(rings[:-1], rings[1:]):
        for i in range(segments):
            j = (i + 1) % segments
            if len(low) == 1:
                bm.faces.new((low[0], high[j], high[i]))
            elif len(high) == 1:
                bm.faces.new((low[i], low[j], high[0]))
            else:
                bm.faces.new((low[i], low[j], high[j], high[i]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def arms(segments):
    """Two small capsules out to the sides; only the body carries them."""
    bm = bmesh.new()
    for sign in (1, -1):
        ring_count = max(3, segments // 2)
        xs = (0.17, 0.30, 0.40)
        rings = []
        for x in xs:
            radius = 0.03 if x < 0.40 else 0.0
            if radius == 0.0:
                rings.append([bm.verts.new((sign * x, 0.0, 0.80))])
            else:
                rings.append([
                    bm.verts.new((sign * x, radius * math.cos(2 * math.pi * i / ring_count),
                                  0.80 + radius * math.sin(2 * math.pi * i / ring_count)))
                    for i in range(ring_count)
                ])
        for low, high in zip(rings[:-1], rings[1:]):
            for i in range(ring_count):
                j = (i + 1) % ring_count
                if len(high) == 1:
                    bm.faces.new((low[i], low[j], high[0]))
                else:
                    bm.faces.new((low[i], low[j], high[j], high[i]))
        bm.faces.new(rings[0]) if len(rings[0]) > 2 else None
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def box_project_uv(bm, region):
    """Project every face along its dominant axis into the part's quadrant of the atlas."""
    u0, v0, size = region
    uv_layer = bm.loops.layers.uv.new('UVMap')
    points = np.array([v.co[:] for v in bm.verts])
    low, high = points.min(axis=0), points.max(axis=0)
    span = float((high - low).max()) or 1.0
    for face in bm.faces:
        normal = face.normal
        axis = max(range(3), key=lambda a: abs(normal[a]))
        pair = {0: (1, 2), 1: (0, 2), 2: (0, 1)}[axis]
        for loop in face.loops:
            co = loop.vert.co
            u = (co[pair[0]] - low[pair[0]]) / span
            v = (co[pair[1]] - low[pair[1]]) / span
            loop[uv_layer].uv = (u0 + size * (0.05 + 0.9 * u), v0 + size * (0.05 + 0.9 * v))


def remap_weights(weights, remap):
    out = {}
    for joint, value in weights.items():
        target = remap.get(joint, joint)
        out[target] = out.get(target, 0.0) + value
    return out


def make_part(node, band, arm_obj, material, parent):
    segments = LOD_SEGMENTS[band]
    bm = revolve(node, PROFILES[node], segments)
    if node == 'body':
        extra = arms(segments)
        extra.verts.ensure_lookup_table()
        offset = len(bm.verts)
        for vert in extra.verts:
            bm.verts.new(vert.co)
        bm.verts.ensure_lookup_table()
        for face in extra.faces:
            bm.faces.new([bm.verts[offset + v.index] for v in face.verts])
        extra.free()
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    box_project_uv(bm, ATLAS_REGION[node])
    deform = bm.verts.layers.deform.verify()
    for vert in bm.verts:
        raw = arm_weights(vert.co.x, vert.co.z) if node == 'body' else skin_weights(vert.co.z)
        for joint, weight in remap_weights(raw, LOD_REMAP[band]).items():
            if weight > 1e-6:
                vert[deform][JOINT_INDEX[joint]] = weight
    name = f'{node}_{band}'
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    mesh.materials.append(material)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    for joint_name, *_rest in JOINTS:
        obj.vertex_groups.new(name=joint_name)
    modifier = obj.modifiers.new('Armature', 'ARMATURE')
    modifier.object = arm_obj
    obj.parent = parent
    return obj


def empty(name, parent=None):
    obj = bpy.data.objects.new(name, None)
    bpy.context.scene.collection.objects.link(obj)
    obj.parent = parent
    return obj


def make_material(name, colour):
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    material.use_backface_culling = True
    bsdf = material.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = colour
    return material


def add_actions(arm_obj):
    arm_obj.animation_data_create()
    clips = [('idle', 'j01_spine', (1, 0, 0), 0.08), ('wave', 'j03_arm_l', (0, 1, 0), 0.9)]
    for name, joint, axis, angle in clips:
        action = bpy.data.actions.new(name)
        arm_obj.animation_data.action = action
        pose_bone = arm_obj.pose.bones[joint]
        pose_bone.rotation_mode = 'QUATERNION'
        half = angle / 2
        turned = (math.cos(half), axis[0] * math.sin(half), axis[1] * math.sin(half),
                  axis[2] * math.sin(half))
        for frame, value in ((1, (1, 0, 0, 0)), (12, turned), (24, (1, 0, 0, 0))):
            pose_bone.rotation_quaternion = value
            pose_bone.keyframe_insert('rotation_quaternion', frame=frame)
        action.use_fake_user = True
    arm_obj.animation_data.action = None
    pose_bone = arm_obj.pose.bones['j01_spine']
    pose_bone.rotation_quaternion = (1, 0, 0, 0)


def write_maps(out_dir):
    """Generate the shared atlas maps (deterministic) and return the materials.json content."""
    maps_dir = out_dir / 'maps'
    maps_dir.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(7)
    yy, xx = np.mgrid[0:MAP_SIZE, 0:MAP_SIZE].astype(np.float32) / MAP_SIZE
    noise = rng.integers(0, 40, (MAP_SIZE, MAP_SIZE)).astype(np.float32)

    base = np.zeros((MAP_SIZE, MAP_SIZE, 4), dtype=np.float32)
    base[..., 0] = 90 + 120 * xx + noise
    base[..., 1] = 110 + 90 * yy + noise
    base[..., 2] = 150 + 60 * np.sin(xx * 18) ** 2 * 1.0 + noise
    base[..., 3] = 255

    height = np.sin(xx * 40) * np.cos(yy * 40)
    gx, gy = np.gradient(height)
    tilt_x, tilt_y = -gx * 6, -gy * 6
    length = np.sqrt(tilt_x ** 2 + tilt_y ** 2 + 1.0)  # unit-length normals, as shaders and ktx --normalize expect
    normal = np.zeros((MAP_SIZE, MAP_SIZE, 4), dtype=np.float32)
    normal[..., 0] = (tilt_x / length * 0.5 + 0.5) * 255
    normal[..., 1] = (tilt_y / length * 0.5 + 0.5) * 255
    normal[..., 2] = (1.0 / length * 0.5 + 0.5) * 255
    normal[..., 3] = 255

    orm = np.zeros((MAP_SIZE, MAP_SIZE, 4), dtype=np.float32)
    orm[..., 0] = 255 - 90 * yy
    orm[..., 1] = 120 + 100 * xx
    orm[..., 2] = 0
    orm[..., 3] = 255

    tint = np.zeros((MAP_SIZE, MAP_SIZE, 4), dtype=np.float32)
    tint[: MAP_SIZE // 2, : MAP_SIZE // 2, 0] = 255
    tint[MAP_SIZE // 2 :, : MAP_SIZE // 2, 1] = 255
    tint[: MAP_SIZE // 2, MAP_SIZE // 2 :, 2] = 255
    tint[..., 3] = 255

    files = {'baseColor': base, 'normal': normal, 'orm': orm, 'tintMask': tint}
    for slot, pixels in files.items():
        png.write_png(maps_dir / f'atlas_{slot}.png', np.clip(pixels, 0, 255).astype(np.uint8))
    entry = {slot: f'maps/atlas_{slot}.png' for slot in files}
    return {
        'version': 1,
        'materials': {
            'mat_body': {**entry, 'tinted': True},
            'mat_trim': {**entry, 'tinted': True},
        },
    }


def main():
    args = cli.parse_args(lambda parser: parser.add_argument('--out', required=True))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    scene.reset_scene()
    arm_obj = build_armature()
    materials = {
        'mat_body': make_material('mat_body', (0.8, 0.8, 0.8, 1.0)),
        'mat_trim': make_material('mat_trim', (0.6, 0.6, 0.7, 1.0)),
    }
    parts = empty('Parts')
    for node in PROFILES:
        holder = empty(node, parts)
        for band in LOD_SEGMENTS:
            make_part(node, band, arm_obj, materials[MATERIALS[node]], holder)
    add_actions(arm_obj)

    materials_json = write_maps(out_dir)
    (out_dir / 'fixture.materials.json').write_text(
        json.dumps(materials_json, indent=2, sort_keys=True) + '\n'
    )
    export.export_glb(out_dir / 'fixture.glb')
    print('FIXTURE_OK', out_dir / 'fixture.glb')


main()
