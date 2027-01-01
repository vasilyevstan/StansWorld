import addon_utils
import bpy

# Blender exports geometry, skeleton and animation only. Textures are generated as PNG
# intermediates and bound, compressed and packed by the Node pipeline (tools/assets).
GLB_OPTIONS = dict(
    export_format='GLB',
    export_image_format='NONE',
    export_materials='EXPORT',
    export_texcoords=True,
    export_normals=True,
    export_tangents=False,
    export_skins=True,
    export_influence_nb=4,
    export_all_influences=False,
    export_animations=True,
    export_animation_mode='ACTIONS',
    export_force_sampling=False,
    export_optimize_animation_size=True,
    export_extras=True,
    export_yup=True,
    export_apply=False,
    export_cameras=False,
    export_lights=False,
    export_leaf_bone=False,
    use_selection=False,
    use_visible=False,
    use_renderable=False,
)


def export_glb(path):
    addon_utils.enable('io_scene_gltf2', default_set=False, persistent=False)
    bpy.ops.export_scene.gltf(filepath=str(path), **GLB_OPTIONS)
