from __future__ import annotations

import numpy as np


def measure_mesh(mesh) -> dict:
    if mesh.is_empty() or len(mesh.vertices) == 0 or len(mesh.triangles) == 0:
        raise ValueError("COLMAP/Open3D did not produce a usable triangle mesh.")

    bounds = mesh.get_axis_aligned_bounding_box()
    extent = np.asarray(bounds.get_extent(), dtype=np.float64)
    is_watertight = bool(mesh.is_watertight())
    volume = abs(float(mesh.get_volume())) if is_watertight else None
    surface_area = float(mesh.get_surface_area()) if len(mesh.triangles) >= 200 else None
    return {
        "extent_m": {"length": float(extent[0]), "width": float(extent[1]), "height": float(extent[2])},
        "volume_m3": volume,
        "surface_area_m2": surface_area,
        "watertight": is_watertight,
        "vertex_count": int(len(mesh.vertices)),
        "triangle_count": int(len(mesh.triangles)),
    }
