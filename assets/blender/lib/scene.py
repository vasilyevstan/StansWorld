import bpy


def reset_scene():
    """Start from an empty, metric scene so a build never depends on leftover state."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.unit_settings.system = 'METRIC'
    scene.unit_settings.scale_length = 1.0
    return scene
