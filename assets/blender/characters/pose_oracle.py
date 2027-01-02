"""E2 oracle: Blender's own depsgraph result for the lod0 meshes of the cosmonaut, for the TypeScript evaluator.

Builds the lod0 band with the build script's own functions, authors the clips, and for a fixed list of frames per
clip assigns the action and evaluates every lod0 vertex through the depsgraph (Blender Z-up converted to glTF Y-up).
The file is {"objects": {name: {"rest": [x, y, z, ...], "clips": {clip: {frame: [x, y, z, ...]}}}}, "frames": {...}}.
The TypeScript side (`tools/assets/src/e2.ts`) matches the decoded pack's vertices to these by their rest position.

Run: Blender -b --factory-startup --python-exit-code 1 -P pose_oracle.py -- --out DIR --file oracle.json
"""

import json
import sys
from pathlib import Path

import bpy
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'characters'))
from lib import cli, scene  # noqa: E402
import clips  # noqa: E402
import cosmonaut  # noqa: E402

# First, last, the blink peak (idle f68), two interior frames and the frame before the last.
ORACLE_FRAMES = {
    'idle': [0, 30, 68, 90, 119, 120],
    'lie_down': [0, 11, 22, 33, 44, 45],
    'sleep': [0, 37, 75, 112, 149, 150],
    'get_up': [0, 11, 22, 33, 44, 45],
}
DECIMALS = 5


def yup(co):
    """Blender (x, y, z) rows to glTF (x, z, -y), rounded flat."""
    flat = np.stack([co[:, 0], co[:, 2], -co[:, 1]], axis=1)
    return [round(float(v), DECIMALS) for v in flat.reshape(-1)]


def vertices(obj, graph=None):
    evaluated = obj.evaluated_get(graph) if graph else obj
    mesh = evaluated.to_mesh() if graph else obj.data
    co = np.empty(len(mesh.vertices) * 3)
    mesh.vertices.foreach_get('co', co)
    if graph:
        evaluated.to_mesh_clear()
    return co.reshape(-1, 3)


def dominant(obj):
    """Name of the vertex group with the largest weight on each vertex, to tell coincident vertices apart."""
    names = {g.index: g.name for g in obj.vertex_groups}
    out = []
    for v in obj.data.vertices:
        best = max(v.groups, key=lambda g: g.weight, default=None)
        out.append(names[best.group] if best else '')
    return out


def weights(obj):
    """Every vertex group weight per vertex as {group name: weight}, to diagnose a skinning difference."""
    names = {g.index: g.name for g in obj.vertex_groups}
    return [{names[g.group]: round(g.weight, 4) for g in v.groups} for v in obj.data.vertices]


def main():
    args = cli.parse_args(lambda p: (p.add_argument('--out', required=True), p.add_argument('--file', required=True)))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    scene.reset_scene()
    assets = cosmonaut.prepare(out_dir)
    arm, objects, _stats = cosmonaut.build_character(('lod0',), assets)
    lod0 = list(objects['lod0'])
    clips.author(arm, lod0)
    payload = {'frames': ORACLE_FRAMES, 'objects': {}}
    for obj in lod0:
        payload['objects'][obj.name] = {'rest': yup(vertices(obj)), 'dominant': dominant(obj), 'weights': weights(obj), 'clips': {}}
    for clip, frames in ORACLE_FRAMES.items():
        for obj in lod0:
            payload['objects'][obj.name]['clips'][clip] = {}
        for frame in frames:
            clips.use_clip(arm, clip, frame)
            graph = bpy.context.evaluated_depsgraph_get()
            for obj in lod0:
                payload['objects'][obj.name]['clips'][clip][str(frame)] = yup(vertices(obj, graph))
    Path(args.file).write_text(json.dumps(payload, separators=(',', ':')) + '\n')
    print('POSE_ORACLE_OK', args.file, sum(len(o['rest']) // 3 for o in payload['objects'].values()), 'vertices')


main()
