"""Contact-sheet renderer: fixed cameras, fixed light rig, 1:1 crops with integer nearest-neighbour zoom.

Runs inside headless Blender (Cycles CPU, fixed seed, no denoise). No PIL: labels are rasterised from a
Blender font curve converted to a mesh, filled with numpy.
"""

import hashlib
import json
import math
from pathlib import Path

import bpy
import bmesh
import mathutils
import numpy as np

from . import png

WIDTH, HEIGHT = 1920, 1080
FOV = math.radians(60.0)
SAMPLES = 64
FOCUS_Z = 0.63  # the camera looks at mid-height of the 1.26 m character

VIEWS = {'front': 0.0, 'threeq': 40.0, 'back': 180.0}
# name: (distance m, crop w, crop h, integer zoom)
DISTANCES = {'close': (1.5, 720, 1080, 1), 'mid': (8.0, 160, 200, 4), 'far': (40.0, 40, 48, 12)}


def sha256_of(paths, extra=''):
    h = hashlib.sha256()
    for p in sorted(str(x) for x in paths):
        h.update(f'{Path(p).parent.name}/{Path(p).name}'.encode())  # no absolute path, so a checkout elsewhere gives the same digest
        h.update(Path(p).read_bytes())
    h.update(extra.encode())
    return h.hexdigest()


def set_world(look):
    world = bpy.data.worlds.new('sky')
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    sky = nt.nodes.new('ShaderNodeTexSky')
    sky.sky_type = 'MULTIPLE_SCATTERING'
    sky.sun_disc = False
    sky.sun_elevation = math.radians(look['sky_elevation'])
    sky.sun_rotation = math.radians(look['sky_rotation'])
    sky.air_density = look.get('air', 1.0)
    bg = nt.nodes.new('ShaderNodeBackground')
    bg.inputs['Strength'].default_value = look['sky_strength']
    out = nt.nodes.new('ShaderNodeOutputWorld')
    nt.links.new(sky.outputs[0], bg.inputs[0])
    nt.links.new(bg.outputs[0], out.inputs[0])
    bpy.context.scene.world = world


def aim(obj, target):
    d = np.asarray(target, float) - np.asarray(obj.location, float)
    obj.rotation_euler = mathutils.Vector(d).to_track_quat('-Z', 'Y').to_euler()


def add_light(kind, energy, colour, angle_or_size, loc, target):
    data = bpy.data.lights.new(kind, kind)
    data.energy = energy
    data.color = colour
    if kind == 'SUN':
        data.angle = math.radians(angle_or_size)
    else:
        data.size = angle_or_size
    obj = bpy.data.objects.new(kind, data)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = loc
    aim(obj, target)
    return obj


LOOKS = {
    'day': dict(sky_elevation=50, sky_rotation=0, sky_strength=0.32, sun=(2.6, (1.0, 0.93, 0.82), 42.0),
                rim=(12.0, (0.75, 0.86, 1.0)), exposure=0.0),
    'dusk': dict(sky_elevation=6, sky_rotation=0, sky_strength=0.12, sun=(2.4, (1.0, 0.55, 0.28), 8.0),
                 rim=(14.0, (0.45, 0.6, 1.0)), exposure=0.0),
}


def build_stage(look_name):
    look = LOOKS[look_name]
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = SAMPLES
    scene.cycles.use_denoising = False
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.seed = 7
    scene.cycles.use_animated_seed = False
    scene.cycles.max_bounces = 6
    scene.cycles.sample_clamp_indirect = 3.0
    scene.render.resolution_x, scene.render.resolution_y = WIDTH, HEIGHT
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_depth = '8'
    scene.view_settings.view_transform = 'Standard'
    scene.view_settings.look = 'None'
    scene.view_settings.exposure = look['exposure']
    scene.display_settings.display_device = 'sRGB'
    set_world(look)
    cam = bpy.data.objects.new('Camera', bpy.data.cameras.new('Camera'))
    cam.data.sensor_fit = 'VERTICAL'
    cam.data.angle_y = FOV
    cam.data.clip_start, cam.data.clip_end = 0.05, 400
    bpy.context.scene.collection.objects.link(cam)
    scene.camera = cam
    mesh = bpy.data.meshes.new('ground')
    n = 64
    ring = [(5.0 * math.cos(2 * math.pi * i / n), 5.0 * math.sin(2 * math.pi * i / n), 0.0) for i in range(n)]
    mesh.from_pydata([(0, 0, 0)] + ring, [], [(0, 1 + i, 1 + (i + 1) % n) for i in range(n)])
    ground = bpy.data.objects.new('ground', mesh)
    mat = bpy.data.materials.new('ground_mat')
    mat.use_nodes = True
    mat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (0.24, 0.27, 0.22, 1)
    mat.node_tree.nodes['Principled BSDF'].inputs['Roughness'].default_value = 0.95
    mesh.materials.append(mat)
    bpy.context.scene.collection.objects.link(ground)
    lights = {
        'sun': add_light('SUN', look['sun'][0], look['sun'][1], 1.5, (0, 0, 5), (0, 0, 0)),
        'rim': add_light('AREA', look['rim'][0], look['rim'][1], 1.2, (0, 3, 3), (0, 0, 0.6)),
    }
    return cam, lights, look


def place_rig(cam, lights, look, azimuth_deg, distance, focus):
    """Camera sits on the -Y side turned by `azimuth`; the key sun is 35 degrees off the camera axis."""
    az = math.radians(azimuth_deg)
    fwd = np.array([math.sin(az), -math.cos(az), 0.0])  # unit vector from focus toward camera
    focus = np.asarray(focus, float)
    cam.location = focus + fwd * distance
    aim(cam, focus)
    key_az = az + math.radians(35)
    key_dir = np.array([math.sin(key_az), -math.cos(key_az), 0.0])
    elev = math.radians(look['sun'][2])
    d = key_dir * math.cos(elev) + np.array([0, 0, math.sin(elev)])
    lights['sun'].location = focus + d * 8
    aim(lights['sun'], focus)
    rim_az = az + math.radians(180 - 40)
    rim_dir = np.array([math.sin(rim_az), -math.cos(rim_az), 0.0])
    lights['rim'].location = focus + rim_dir * 3 + np.array([0, 0, 2.5])
    aim(lights['rim'], focus)


def render_crop(cam, distance, crop_w, crop_h, path, focus_z=FOCUS_Z, backdrop=None, with_alpha=False):
    """Render a centred crop. `backdrop` (sRGB grey level) composites the character over a flat colour
    instead of the sky; the sky still lights it."""
    scene = bpy.context.scene
    scene.render.film_transparent = backdrop is not None or with_alpha
    ground = bpy.data.objects.get('ground')
    if ground:
        ground.hide_render = backdrop is not None or with_alpha
    scene.render.use_border = True
    scene.render.use_crop_to_border = True
    x0 = (WIDTH - crop_w) // 2
    y0 = (HEIGHT - crop_h) // 2
    scene.render.border_min_x = x0 / WIDTH
    scene.render.border_max_x = (x0 + crop_w) / WIDTH
    scene.render.border_min_y = y0 / HEIGHT
    scene.render.border_max_y = (y0 + crop_h) / HEIGHT
    scene.render.filepath = str(path)
    bpy.ops.render.render(write_still=True)
    img = bpy.data.images.load(str(path))
    img.colorspace_settings.name = 'Non-Color'
    arr = np.array(img.pixels[:], dtype=np.float32).reshape(img.size[1], img.size[0], 4)
    bpy.data.images.remove(img)
    if with_alpha:  # transparent film, straight RGBA (no backdrop composite)
        return np.flipud(arr)
    if backdrop is not None:
        a = arr[..., 3:4]
        arr = np.concatenate([arr[..., :3] * a + backdrop * (1 - a), a], axis=-1)
    return np.flipud(arr[..., :3])


# ---- text -------------------------------------------------------------------------------------------

def text_mask(text, px_height):
    """Boolean mask of `text` set in Blender's default font, about px_height tall."""
    curve = bpy.data.curves.new('label', 'FONT')
    curve.body = text
    curve.size = 1.0
    obj = bpy.data.objects.new('label', curve)
    bpy.context.scene.collection.objects.link(obj)
    dg = bpy.context.evaluated_depsgraph_get()
    ev = obj.evaluated_get(dg)
    me = ev.to_mesh()
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    pts = np.array([(v.co.x, v.co.y) for v in bm.verts])
    tris = [[l.vert.index for l in f.loops] for f in bm.faces]
    bm.free()
    ev.to_mesh_clear()
    bpy.data.objects.remove(obj)
    bpy.data.curves.remove(curve)
    if not len(pts):
        return np.zeros((1, 1), bool)
    scale = px_height / 0.72
    pts = pts * scale
    mn = pts.min(axis=0)
    pts -= mn
    w, h = int(pts[:, 0].max()) + 3, int(px_height * 1.3) + 3
    mask = np.zeros((h, w), bool)
    ys, xs = np.mgrid[0:h, 0:w]
    xs = xs + 0.5
    ys = ys + 0.5
    for a, b, c in tris:
        pa, pb, pc = pts[a], pts[b], pts[c]
        x0, x1 = int(min(pa[0], pb[0], pc[0])), int(max(pa[0], pb[0], pc[0])) + 1
        y0, y1 = int(min(pa[1], pb[1], pc[1])), int(max(pa[1], pb[1], pc[1])) + 1
        sx, sy = xs[y0:y1, x0:x1], ys[y0:y1, x0:x1]
        d = (pb[1] - pc[1]) * (pa[0] - pc[0]) + (pc[0] - pb[0]) * (pa[1] - pc[1])
        if abs(d) < 1e-12:
            continue
        l1 = ((pb[1] - pc[1]) * (sx - pc[0]) + (pc[0] - pb[0]) * (sy - pc[1])) / d
        l2 = ((pc[1] - pa[1]) * (sx - pc[0]) + (pa[0] - pc[0]) * (sy - pc[1])) / d
        inside = (l1 >= 0) & (l2 >= 0) & (1 - l1 - l2 >= 0)
        mask[y0:y1, x0:x1] |= inside
    return np.flipud(mask)


def blit_text(canvas, text, x, y, px_height=22, colour=(1, 1, 1)):
    mask = text_mask(text, px_height)
    h, w = mask.shape
    h = min(h, canvas.shape[0] - y)
    w = min(w, canvas.shape[1] - x)
    canvas[y:y + h, x:x + w][mask[:h, :w]] = colour


def zoom(img, k):
    return np.repeat(np.repeat(img, k, axis=0), k, axis=1) if k > 1 else img


def save_srgb(path, arr01):
    """Write an sRGB-encoded float array (already display-referred) to PNG."""
    png.write_png(path, (np.clip(arr01, 0, 1) * 255 + 0.5).astype(np.uint8))


def make_sheet(title_lines, tiles, gap=12, margin=12, header=92, bg=(0.08, 0.08, 0.09)):
    """tiles: list of (caption, rgb float array). Laid out left to right, captions below."""
    h = max(t[1].shape[0] for t in tiles)
    w = sum(t[1].shape[1] for t in tiles) + gap * (len(tiles) - 1) + 2 * margin
    sheet = np.ones((header + h + 40 + margin, w, 3), np.float32) * np.array(bg, np.float32)
    for i, line in enumerate(title_lines):
        blit_text(sheet, line, margin, 8 + 28 * i, 20)
    x = margin
    for caption, img in tiles:
        sheet[header:header + img.shape[0], x:x + img.shape[1]] = img
        blit_text(sheet, caption, x, header + h + 8, 18, (0.85, 0.9, 1.0))
        x += img.shape[1] + gap
    return sheet


def write_sidecar(path, data):
    Path(path).write_text(json.dumps(data, indent=2, sort_keys=True) + '\n')


def glass_shadow_passthrough(name='cosmo_glass'):
    """Render-only: shadow rays pass through the dome glass so it does not shade the face or cause fireflies."""
    mat = bpy.data.materials.get(name)
    if mat is None:
        return
    nt = mat.node_tree
    bsdf = nt.nodes['Principled BSDF']
    out = nt.nodes['Material Output']
    lp = nt.nodes.new('ShaderNodeLightPath')
    tr = nt.nodes.new('ShaderNodeBsdfTransparent')
    mix = nt.nodes.new('ShaderNodeMixShader')
    nt.links.new(lp.outputs['Is Shadow Ray'], mix.inputs[0])
    nt.links.new(bsdf.outputs[0], mix.inputs[1])
    nt.links.new(tr.outputs[0], mix.inputs[2])
    nt.links.new(mix.outputs[0], out.inputs['Surface'])


def _srgb_linear(c):
    return [((v / 255.0 + 0.055) / 1.055) ** 2.4 if v > 10.3 else v / 255.0 / 12.92 for v in c]


def _sock(sockets, identifier):
    return next(x for x in sockets if x.identifier == identifier)


def glass_fresnel_edge(name='cosmo_glass', rim=(150, 200, 240), line=(60, 110, 180)):
    """Render-only stand-in for the runtime glass shader (the fresnel edge belongs to M1d): by facing angle
    (|N.I| = sqrt(1 - rho^2) at radius fraction rho) the outer 8 percent of the dome's projected radius is a mid-blue
    at alpha >= 0.55 and the outermost 2 percent a darker blue line at alpha >= 0.8; the centre keeps the painted alpha."""
    mat = bpy.data.materials.get(name)
    if mat is None:
        return
    nt = mat.node_tree
    bsdf = nt.nodes['Principled BSDF']
    nodes, links = nt.nodes, nt.links
    bsdf.inputs['Specular IOR Level'].default_value = 0.05  # grazing reflection of the sky would whiten the rim line
    geo = nodes.new('ShaderNodeNewGeometry')
    dot = nodes.new('ShaderNodeVectorMath')
    dot.operation = 'DOT_PRODUCT'
    links.new(geo.outputs['Normal'], dot.inputs[0])
    links.new(geo.outputs['Incoming'], dot.inputs[1])
    ab = nodes.new('ShaderNodeMath')
    ab.operation = 'ABSOLUTE'
    links.new(dot.outputs['Value'], ab.inputs[0])

    def ramp(lo_full, hi_zero):
        m = nodes.new('ShaderNodeMapRange')
        m.clamp = True
        m.inputs['From Min'].default_value = hi_zero
        m.inputs['From Max'].default_value = lo_full
        links.new(ab.outputs[0], m.inputs['Value'])
        return m.outputs['Result']

    band, edge = ramp(0.39, 0.45), ramp(0.19, 0.26)
    alpha_in = next(l for l in links if l.to_socket == bsdf.inputs['Alpha']).from_socket
    a1 = nodes.new('ShaderNodeMix')
    a1.data_type = 'FLOAT'
    links.new(band, _sock(a1.inputs, 'Factor_Float'))
    links.new(alpha_in, _sock(a1.inputs, 'A_Float'))
    _sock(a1.inputs, 'B_Float').default_value = 0.6
    a2 = nodes.new('ShaderNodeMix')
    a2.data_type = 'FLOAT'
    links.new(edge, _sock(a2.inputs, 'Factor_Float'))
    links.new(_sock(a1.outputs, 'Result_Float'), _sock(a2.inputs, 'A_Float'))
    _sock(a2.inputs, 'B_Float').default_value = 0.85
    links.new(_sock(a2.outputs, 'Result_Float'), bsdf.inputs['Alpha'])
    c_in = next((l.from_socket for l in links if l.to_socket == bsdf.inputs['Base Color']), None)
    c1 = nodes.new('ShaderNodeMix')
    c1.data_type = 'RGBA'
    links.new(band, _sock(c1.inputs, 'Factor_Float'))
    if c_in is not None:
        links.new(c_in, _sock(c1.inputs, 'A_Color'))
    _sock(c1.inputs, 'B_Color').default_value = (*_srgb_linear(rim), 1.0)
    c2 = nodes.new('ShaderNodeMix')
    c2.data_type = 'RGBA'
    links.new(edge, _sock(c2.inputs, 'Factor_Float'))
    links.new(_sock(c1.outputs, 'Result_Color'), _sock(c2.inputs, 'A_Color'))
    _sock(c2.inputs, 'B_Color').default_value = (*_srgb_linear(line), 1.0)
    links.new(_sock(c2.outputs, 'Result_Color'), bsdf.inputs['Base Color'])


