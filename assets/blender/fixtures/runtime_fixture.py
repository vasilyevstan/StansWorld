"""Runtime fixture: two small rigged packs that exercise the browser character runtime.

Unlike the M1b pipeline fixture it has all four LOD bands and the three material classes of the plan
(docs/ART.md): an opaque atlas class, an alpha-tested (MASK) hair-card class and a glass (BLEND) visor.
The classes per band are 3 / 3 / 2 / 1: at lod1 the visor and at lod2 the hair cards are drawn with the
opaque material (an asset property, not something the runtime merges away).

Two packs, `runtime_a` and `runtime_b`, share the same four atlas maps (one function writes the PNGs, so
the content hashes are equal and the pack manifest lists one texture file per map) and differ in the mesh
of one part, the headwear.

Run: Blender -b --factory-startup --python-exit-code 1 -P runtime_fixture.py -- --out <stage dir>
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

# name, parent, head, tail (armature space, metres, Z up; the character faces -Y)
JOINTS = [
    ('j00_root', None, (0.0, 0.0, 0.30), (0.0, 0.0, 0.45)),
    ('j01_spine', 'j00_root', (0.0, 0.0, 0.45), (0.0, 0.0, 0.85)),
    ('j02_head', 'j01_spine', (0.0, 0.0, 0.85), (0.0, 0.0, 1.20)),
    ('j03_arm_l', 'j01_spine', (0.15, 0.0, 0.80), (0.40, 0.0, 0.80)),
    ('j04_arm_r', 'j01_spine', (-0.15, 0.0, 0.80), (-0.40, 0.0, 0.80)),
    ('j05_hand_l', 'j03_arm_l', (0.40, 0.0, 0.80), (0.55, 0.0, 0.80)),
    ('j06_hand_r', 'j04_arm_r', (-0.40, 0.0, 0.80), (-0.55, 0.0, 0.80)),
    ('j07_tail', 'j00_root', (0.0, 0.10, 0.38), (0.0, 0.35, 0.25)),
]
JOINT_INDEX = {name: i for i, (name, *_rest) in enumerate(JOINTS)}

BANDS = ['lodH', 'lod0', 'lod1', 'lod2']
# Joints a lower band drops hand their weight to the named parent.
LOD_REMAP = {
    'lodH': {},
    'lod0': {},
    'lod1': {'j05_hand_l': 'j03_arm_l', 'j06_hand_r': 'j04_arm_r'},
    'lod2': {
        'j03_arm_l': 'j01_spine',
        'j04_arm_r': 'j01_spine',
        'j05_hand_l': 'j01_spine',
        'j06_hand_r': 'j01_spine',
    },
}
LOD_SEGMENTS = {'lodH': 24, 'lod0': 16, 'lod1': 8, 'lod2': 6}
LOD_CARDS = {'lodH': 10, 'lod0': 8, 'lod1': 6, 'lod2': 4}

BODY = 'body'
VEST = 'top_01_runtime_vest'
CAP = 'headwear_01_runtime_cap'
HAIR = 'hair_01_runtime_cards'
VISOR = 'visor_01_runtime_glass'
PARTS = [BODY, VEST, CAP, HAIR, VISOR]

# One atlas: each part owns a square of the UV space (u0, v0, size).
ATLAS_REGION = {
    BODY: (0.0, 0.5, 0.5),
    VEST: (0.5, 0.5, 0.5),
    CAP: (0.0, 0.0, 0.5),
    HAIR: (0.5, 0.25, 0.25),
    VISOR: (0.75, 0.25, 0.25),
}

# Revolve profiles of (radius, z); the first and last radius are 0 so every part is closed.
PROFILES = {
    BODY: [(0.0, 0.30), (0.13, 0.32), (0.15, 0.55), (0.13, 0.85), (0.06, 0.88), (0.07, 0.92),
           (0.13, 1.00), (0.15, 1.10), (0.09, 1.20), (0.0, 1.22)],
    VEST: [(0.0, 0.40), (0.17, 0.42), (0.18, 0.60), (0.16, 0.82), (0.0, 0.84)],
}
CAP_PROFILES = {
    'runtime_a': [(0.0, 1.00), (0.17, 1.02), (0.19, 1.10), (0.14, 1.24), (0.0, 1.27)],
    'runtime_b': [(0.0, 1.02), (0.18, 1.04), (0.17, 1.14), (0.09, 1.28), (0.0, 1.42)],
}

# Material of each part at each band (classes: mat_atlas opaque, mat_hair MASK, mat_glass BLEND).
def material_of(part, band):
    if part == HAIR:
        return 'mat_hair' if band != 'lod2' else 'mat_atlas'
    if part == VISOR:
        return 'mat_glass' if band in ('lodH', 'lod0') else 'mat_atlas'
    return 'mat_atlas'


MAP_SIZE = 256
CLIPS = [
    # name, joint, axis, angle (radians)
    ('idle', 'j01_spine', (1, 0, 0), 0.08),
    ('walk', 'j07_tail', (0, 0, 1), 0.7),
    ('wave', 'j05_hand_l', (0, 1, 0), 0.9),
]
# A clip that moves the root far (pose-bone location, metres): the bounds test needs a pose a long
# way from the bind pose.
SLIDE_JOINT = 'j00_root'
SLIDE_DELTA = (0.0, 5.0, 0.0)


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


def body_weights(co):
    """Torso by height, arms and hands by distance along x, the tail by y; mixed near every joint."""
    x, y, z = co
    if y > 0.11:
        t = min(1.0, (y - 0.11) / 0.06)
        return {'j00_root': 1.0 - t, 'j07_tail': t}
    if abs(x) > 0.16:
        side = 'l' if x > 0 else 'r'
        t = min(1.0, max(0.0, (abs(x) - 0.36) / 0.08))
        return {f'j0{3 if side == "l" else 4}_arm_{side}': 1.0 - t,
                f'j0{5 if side == "l" else 6}_hand_{side}': t}
    return skin_weights(z)


def revolve(profile, segments):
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


def add_limb(bm, start, end, radius, sides):
    """A closed tube from `start` to `end` with a pointed tip, merged into `bm`."""
    a, b = np.array(start), np.array(end)
    axis = (b - a) / np.linalg.norm(b - a)
    helper = np.array([0.0, 0.0, 1.0]) if abs(axis[2]) < 0.9 else np.array([1.0, 0.0, 0.0])
    u = np.cross(axis, helper)
    u /= np.linalg.norm(u)
    v = np.cross(axis, u)
    rings = []
    for t, r in ((0.0, radius), (0.55, radius), (0.85, radius * 0.7)):
        centre = a + (b - a) * t
        rings.append([
            bm.verts.new(tuple(centre + r * (math.cos(2 * math.pi * i / sides) * u
                                             + math.sin(2 * math.pi * i / sides) * v)))
            for i in range(sides)
        ])
    tip = bm.verts.new(tuple(b))
    base = bm.verts.new(tuple(a))
    for low, high in zip(rings[:-1], rings[1:]):
        for i in range(sides):
            j = (i + 1) % sides
            bm.faces.new((low[i], low[j], high[j], high[i]))
    for i in range(sides):
        j = (i + 1) % sides
        bm.faces.new((rings[-1][i], rings[-1][j], tip))
        bm.faces.new((rings[0][j], rings[0][i], base))


def body_mesh(segments):
    bm = revolve(PROFILES[BODY], segments)
    sides = max(4, segments // 2)
    add_limb(bm, (0.13, 0.0, 0.80), (0.55, 0.0, 0.80), 0.03, sides)
    add_limb(bm, (-0.13, 0.0, 0.80), (-0.55, 0.0, 0.80), 0.03, sides)
    add_limb(bm, (0.0, 0.10, 0.38), (0.0, 0.35, 0.25), 0.035, sides)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def hair_mesh(cards):
    """Vertical cards around the head, each one a quad (two triangles) with the full region as its UVs."""
    bm = bmesh.new()
    radius, low, high, half = 0.19, 1.00, 1.32, 0.085
    for i in range(cards):
        angle = 2 * math.pi * i / cards + 0.3
        tangent = (-math.sin(angle), math.cos(angle))
        centre = (radius * math.cos(angle), radius * math.sin(angle))
        corners = [
            (centre[0] - half * tangent[0], centre[1] - half * tangent[1], low),
            (centre[0] + half * tangent[0], centre[1] + half * tangent[1], low),
            (centre[0] + half * tangent[0] * 0.5, centre[1] + half * tangent[1] * 0.5, high),
            (centre[0] - half * tangent[0] * 0.5, centre[1] - half * tangent[1] * 0.5, high),
        ]
        bm.faces.new([bm.verts.new(c) for c in corners])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def visor_mesh(segments):
    """A curved band across the front of the head (the character faces -Y)."""
    bm = bmesh.new()
    steps = max(3, segments // 2)
    rows = []
    for z in (0.98, 1.10):
        rows.append([
            bm.verts.new((0.205 * math.sin(a), -0.205 * math.cos(a), z))
            for a in (math.radians(-55 + 110 * i / steps) for i in range(steps + 1))
        ])
    for i in range(steps):
        bm.faces.new((rows[0][i], rows[0][i + 1], rows[1][i + 1], rows[1][i]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def box_project_uv(bm, region, whole=False):
    """Project every face along its dominant axis into the part's square of the atlas.

    `whole` maps each face onto the full square instead (cards and visor carry one patch of the atlas).
    """
    u0, v0, size = region
    uv_layer = bm.loops.layers.uv.new('UVMap')
    points = np.array([v.co[:] for v in bm.verts])
    low, high = points.min(axis=0), points.max(axis=0)
    span = float((high - low).max()) or 1.0
    for face in bm.faces:
        if whole:
            corners = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]
            for index, loop in enumerate(face.loops):
                u, v = corners[index % 4]
                loop[uv_layer].uv = (u0 + size * (0.05 + 0.9 * u), v0 + size * (0.05 + 0.9 * v))
            continue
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


def mesh_of(part, band, pack):
    segments = LOD_SEGMENTS[band]
    if part == BODY:
        return body_mesh(segments), False
    if part == VEST:
        return revolve(PROFILES[VEST], segments), False
    if part == CAP:
        return revolve(CAP_PROFILES[pack], segments), False
    if part == HAIR:
        return hair_mesh(LOD_CARDS[band]), True
    return visor_mesh(segments), True


def make_part(part, band, pack, arm_obj, materials, parent):
    bm, whole = mesh_of(part, band, pack)
    box_project_uv(bm, ATLAS_REGION[part], whole)
    deform = bm.verts.layers.deform.verify()
    for vert in bm.verts:
        raw = body_weights(vert.co) if part == BODY else skin_weights(vert.co.z)
        if part in (HAIR, VISOR):
            raw = {'j02_head': 1.0}
        for joint, weight in remap_weights(raw, LOD_REMAP[band]).items():
            if weight > 1e-6:
                vert[deform][JOINT_INDEX[joint]] = weight
    name = f'{part}_{band}'
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    mesh.materials.append(materials[material_of(part, band)])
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


def make_materials(maps):
    """The three classes, fed by the atlas PNGs the optimiser binds to the same names."""

    def image(path, srgb):
        im = bpy.data.images.load(str(path))
        im.colorspace_settings.name = 'sRGB' if srgb else 'Non-Color'
        return im

    made = {}
    for name in ('mat_atlas', 'mat_hair', 'mat_glass'):
        m = bpy.data.materials.new(name)
        m.use_nodes = True
        nt = m.node_tree
        bsdf = nt.nodes['Principled BSDF']
        base = nt.nodes.new('ShaderNodeTexImage')
        base.image = image(maps['baseColor'], True)
        nt.links.new(base.outputs['Color'], bsdf.inputs['Base Color'])
        normal = nt.nodes.new('ShaderNodeTexImage')
        normal.image = image(maps['normal'], False)
        nmap = nt.nodes.new('ShaderNodeNormalMap')
        nt.links.new(normal.outputs['Color'], nmap.inputs['Color'])
        nt.links.new(nmap.outputs['Normal'], bsdf.inputs['Normal'])
        orm = nt.nodes.new('ShaderNodeTexImage')
        orm.image = image(maps['orm'], False)
        sep = nt.nodes.new('ShaderNodeSeparateColor')
        nt.links.new(orm.outputs['Color'], sep.inputs['Color'])
        nt.links.new(sep.outputs['Green'], bsdf.inputs['Roughness'])
        nt.links.new(sep.outputs['Blue'], bsdf.inputs['Metallic'])
        m.use_backface_culling = name == 'mat_atlas'
        if name == 'mat_hair':
            rnd = nt.nodes.new('ShaderNodeMath')
            rnd.operation = 'ROUND'
            nt.links.new(base.outputs['Alpha'], rnd.inputs[0])
            nt.links.new(rnd.outputs['Value'], bsdf.inputs['Alpha'])
        elif name == 'mat_glass':
            nt.links.new(base.outputs['Alpha'], bsdf.inputs['Alpha'])
            m.blend_method = 'BLEND'
        made[name] = m
    return made


def set_linear(action):
    """Linear keys (the exporter writes LINEAR samplers); Blender 5 keeps the curves in layered channelbags."""
    for layer in action.layers:
        for strip in layer.strips:
            for bag in strip.channelbags:
                for fcurve in bag.fcurves:
                    for key in fcurve.keyframe_points:
                        key.interpolation = 'LINEAR'


def add_actions(arm_obj):
    arm_obj.animation_data_create()
    bpy.context.preferences.edit.keyframe_new_interpolation_type = 'LINEAR'
    for name, joint, axis, angle in CLIPS:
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
        set_linear(action)
    action = bpy.data.actions.new('slide')
    arm_obj.animation_data.action = action
    pose_bone = arm_obj.pose.bones[SLIDE_JOINT]
    for frame, value in ((1, (0.0, 0.0, 0.0)), (12, SLIDE_DELTA), (24, (0.0, 0.0, 0.0))):
        pose_bone.location = value
        pose_bone.keyframe_insert('location', frame=frame)
    action.use_fake_user = True
    set_linear(action)
    arm_obj.animation_data.action = None
    pose_bone.location = (0.0, 0.0, 0.0)
    for _name, joint, _axis, _angle in CLIPS:
        arm_obj.pose.bones[joint].rotation_quaternion = (1, 0, 0, 0)


def write_maps(out_dir):
    """Generate the atlas maps once (deterministic); every pack lists the same files."""
    maps_dir = out_dir / 'maps'
    maps_dir.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(11)
    yy, xx = np.mgrid[0:MAP_SIZE, 0:MAP_SIZE].astype(np.float32) / MAP_SIZE
    noise = rng.integers(0, 40, (MAP_SIZE, MAP_SIZE)).astype(np.float32)

    base = np.zeros((MAP_SIZE, MAP_SIZE, 4), dtype=np.float32)
    base[..., 0] = 90 + 120 * xx + noise
    base[..., 1] = 110 + 90 * yy + noise
    base[..., 2] = 150 + 60 * np.sin(xx * 18) ** 2 + noise
    base[..., 3] = 255
    # Hair-card square: vertical strands, alpha 255 or 0 (an alpha-tested cut). Visor square: 40 % alpha.
    hair_u, hair_v, hair_size = ATLAS_REGION[HAIR]
    visor_u, visor_v, visor_size = ATLAS_REGION[VISOR]
    hair = (slice(int(hair_v * MAP_SIZE), int((hair_v + hair_size) * MAP_SIZE)),
            slice(int(hair_u * MAP_SIZE), int((hair_u + hair_size) * MAP_SIZE)))
    visor = (slice(int(visor_v * MAP_SIZE), int((visor_v + visor_size) * MAP_SIZE)),
             slice(int(visor_u * MAP_SIZE), int((visor_u + visor_size) * MAP_SIZE)))
    columns = np.arange(hair[1].start, hair[1].stop)
    base[hair[0], hair[1], 3] = np.where((columns // 4) % 2 == 0, 255, 0)[None, :]
    base[visor[0], visor[1], 3] = 100
    base[visor[0], visor[1], 0] = 120
    base[visor[0], visor[1], 1] = 200
    base[visor[0], visor[1], 2] = 230

    height = np.sin(xx * 40) * np.cos(yy * 40)
    gx, gy = np.gradient(height)
    tilt_x, tilt_y = -gx * 6, -gy * 6
    length = np.sqrt(tilt_x ** 2 + tilt_y ** 2 + 1.0)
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
    half = MAP_SIZE // 2
    tint[:half, :half, 0] = 255
    tint[half:, :half, 1] = 255
    tint[:half, half:, 2] = 255
    tint[..., 3] = 255

    files = {'baseColor': base, 'normal': normal, 'orm': orm, 'tintMask': tint}
    for slot, pixels in files.items():
        png.write_png(maps_dir / f'atlas_{slot}.png', np.clip(pixels, 0, 255).astype(np.uint8))
    return {slot: maps_dir / f'atlas_{slot}.png' for slot in files}


def materials_json():
    entry = {slot: f'maps/atlas_{slot}.png' for slot in ('baseColor', 'normal', 'orm', 'tintMask')}
    return {
        'version': 1,
        'materials': {
            'mat_atlas': {**entry, 'tinted': True},
            'mat_hair': {**entry, 'tinted': True},
            'mat_glass': {**entry},
        },
    }


def build_pack(pack, out_dir, maps):
    scene.reset_scene()
    arm_obj = build_armature()
    materials = make_materials(maps)
    parts = empty('Parts')
    for part in PARTS:
        holder = empty(part, parts)
        for band in BANDS:
            make_part(part, band, pack, arm_obj, materials, holder)
    add_actions(arm_obj)
    (out_dir / f'{pack}.materials.json').write_text(
        json.dumps(materials_json(), indent=2, sort_keys=True) + '\n'
    )
    export.export_glb(out_dir / f'{pack}.glb')
    print('FIXTURE_OK', out_dir / f'{pack}.glb')


def main():
    args = cli.parse_args(lambda parser: parser.add_argument('--out', required=True))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    maps = write_maps(out_dir)
    for pack in ('runtime_a', 'runtime_b'):
        build_pack(pack, out_dir, maps)


main()
