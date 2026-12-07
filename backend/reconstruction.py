from __future__ import annotations

import os
import shutil
import subprocess
import threading
import tempfile
import time
from pathlib import Path
from typing import Callable

import cv2
import numpy as np
import open3d as o3d
import trimesh

from calibration import estimate_reconstruction_scale
from measurements import measure_mesh


class ScanCancelled(Exception):
    pass


def _run(
    command: list[str],
    stage: str,
    progress: int,
    update: Callable,
    cancel_event: threading.Event,
    timeout: int = 1800,
) -> None:
    update(stage, progress)
    with tempfile.TemporaryFile() as log_file:
        process = subprocess.Popen(command, stdout=log_file, stderr=subprocess.STDOUT)
        started = time.monotonic()
        while process.poll() is None:
            if cancel_event.is_set():
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                raise ScanCancelled("Scan cancelled by user.")
            if time.monotonic() - started > timeout:
                process.kill()
                process.wait()
                raise RuntimeError(f"COLMAP step timed out: {stage}")
            time.sleep(0.5)

        log_file.seek(0, os.SEEK_END)
        end = log_file.tell()
        log_file.seek(max(0, end - 5000))
        output = log_file.read().decode("utf-8", errors="replace")
        if process.returncode != 0:
            raise RuntimeError(f"COLMAP failed during {stage}. {output.strip()[-1200:]}")


def _blur_warnings(image_directory: Path, names: list[str]) -> list[str]:
    variances = []
    for name in names:
        gray = cv2.imread(str(image_directory / name), cv2.IMREAD_GRAYSCALE)
        if gray is not None:
            variances.append(float(cv2.Laplacian(gray, cv2.CV_64F).var()))
    if not variances:
        return ["Image sharpness could not be evaluated."]
    blurry = sum(value < 45 for value in variances)
    if blurry >= max(2, len(variances) // 4):
        return [f"{blurry} of {len(variances)} images look soft or blurred; remove them and capture sharper overlapping views."]
    return []


def run_reconstruction(
    job_id: str,
    job_directory: Path,
    marker_size_mm: float,
    colmap_exe: str,
    update: Callable,
    cancel_event: threading.Event,
) -> dict:
    image_directory = job_directory / "images"
    database_path = job_directory / "database.db"
    sparse_path = job_directory / "sparse"
    dense_path = job_directory / "dense"
    text_model_path = job_directory / "sparse-text"
    dense_path.mkdir(parents=True, exist_ok=True)

    image_names = sorted(path.name for path in image_directory.iterdir() if path.is_file())
    warnings = _blur_warnings(image_directory, image_names)
    command = [colmap_exe]
    _run(command + ["feature_extractor", "--database_path", str(database_path), "--image_path", str(image_directory), "--ImageReader.single_camera", "1", "--ImageReader.camera_model", "OPENCV"], "Detecting image features", 8, update, cancel_event)
    _run(command + ["exhaustive_matcher", "--database_path", str(database_path)], "Matching overlapping views", 20, update, cancel_event)
    _run(command + ["mapper", "--database_path", str(database_path), "--image_path", str(image_directory), "--output_path", str(sparse_path)], "Estimating camera poses and sparse geometry", 34, update, cancel_event)
    sparse_models = sorted(path for path in sparse_path.iterdir() if path.is_dir()) if sparse_path.exists() else []
    if not sparse_models:
        raise RuntimeError("COLMAP could not register the images. Use more overlapping, textured, sharp photos and try again.")
    model_path = sparse_models[0]
    _run(command + ["model_converter", "--input_path", str(model_path), "--output_path", str(text_model_path), "--output_type", "TXT"], "Preparing marker calibration", 43, update, cancel_event)
    calibration = estimate_reconstruction_scale(image_directory, text_model_path, marker_size_mm)
    warnings.extend(calibration.get("warnings", []))
    if not calibration.get("calibrated"):
        warnings.append("The GLB can be viewed, but real-world dimensions, volume, and area are withheld because scale calibration failed.")

    _run(command + ["image_undistorter", "--image_path", str(image_directory), "--input_path", str(model_path), "--output_path", str(dense_path), "--output_type", "COLMAP"], "Undistorting images for dense reconstruction", 52, update, cancel_event)
    _run(command + ["patch_match_stereo", "--workspace_path", str(dense_path), "--workspace_format", "COLMAP", "--PatchMatchStereo.geom_consistency", "true"], "Building dense point cloud", 65, update, cancel_event, timeout=3600)
    fused_path = dense_path / "fused.ply"
    _run(command + ["stereo_fusion", "--workspace_path", str(dense_path), "--workspace_format", "COLMAP", "--input_type", "geometric", "--output_path", str(fused_path)], "Fusing dense views", 77, update, cancel_event, timeout=3600)

    if cancel_event.is_set():
        raise ScanCancelled("Scan cancelled by user.")
    update("Reconstructing and validating mesh", 84)
    cloud = o3d.io.read_point_cloud(str(fused_path))
    if len(cloud.points) < 100:
        raise RuntimeError("The dense reconstruction contains too few points for a reliable mesh. Add more textured, overlapping photos.")
    cloud_extent = float(np.max(cloud.get_max_bound() - cloud.get_min_bound()))
    if not np.isfinite(cloud_extent) or cloud_extent <= 0:
        raise RuntimeError("COLMAP produced a point cloud without usable spatial extent.")
    cloud = cloud.voxel_down_sample(voxel_size=cloud_extent / 1000)
    if len(cloud.points) < 30:
        raise RuntimeError("Too few unique 3D points remain after filtering; use sharper, more varied photos.")
    cloud.estimate_normals(search_param=o3d.geometry.KDTreeSearchParamHybrid(radius=cloud_extent / 40, max_nn=40))
    cloud.orient_normals_consistent_tangent_plane(30)
    mesh, density = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(cloud, depth=9, scale=1.08)
    density_values = np.asarray(density)
    if density_values.size:
        mesh.remove_vertices_by_mask(density_values < np.quantile(density_values, 0.08))
    bounds = o3d.geometry.AxisAlignedBoundingBox(cloud.get_min_bound(), cloud.get_max_bound())
    mesh = mesh.crop(bounds)
    mesh.remove_duplicated_vertices()
    mesh.remove_duplicated_triangles()
    mesh.remove_degenerate_triangles()
    mesh.remove_non_manifold_edges()
    if mesh.is_empty() or len(mesh.triangles) < 100:
        raise RuntimeError("Mesh reconstruction produced an incomplete surface. Capture more overlapping images with visible texture.")

    if cancel_event.is_set():
        raise ScanCancelled("Scan cancelled by user.")
    if calibration.get("calibrated"):
        scale = float(calibration["scale_m_per_colmap_unit"])
        mesh.scale(scale, center=(0, 0, 0))
    if mesh.is_orientable():
        mesh.orient_triangles()
    mesh.compute_vertex_normals()
    metrics = measure_mesh(mesh)
    mesh_path = job_directory / "model.glb"
    vertex_colors = np.asarray(mesh.vertex_colors) if mesh.has_vertex_colors() else None
    visual = None
    if vertex_colors is not None and len(vertex_colors) == len(mesh.vertices):
        colors = np.clip(vertex_colors * 255, 0, 255).astype(np.uint8)
        visual = trimesh.visual.ColorVisuals(vertex_colors=colors)
    export_mesh = trimesh.Trimesh(vertices=np.asarray(mesh.vertices), faces=np.asarray(mesh.triangles), visual=visual, process=False)
    export_mesh.export(mesh_path, file_type="glb")

    registered_images = len(__import__("calibration").load_colmap_text_model(text_model_path)[1])
    calibrated = bool(calibration.get("calibrated"))
    dimensions_m = metrics["extent_m"] if calibrated else None
    volume_m3 = metrics["volume_m3"] if calibrated else None
    surface_area_m2 = metrics["surface_area_m2"] if calibrated else None
    confidence = "high" if calibrated and registered_images >= 30 and calibration.get("observations", 0) >= 5 and calibration.get("scale_relative_spread", 1) < 0.12 else "medium" if calibrated else "unavailable (uncalibrated)"
    if calibrated and not metrics["watertight"]:
        warnings.append("The reconstructed mesh is not watertight; mesh volume is unavailable.")
    if calibrated and metrics["surface_area_m2"] is None:
        warnings.append("Surface area is unavailable because the mesh has too few triangles.")

    update("Reconstruction complete", 100)
    return {
        "job_id": job_id,
        "reconstruction_status": "Complete",
        "dimensions_m": dimensions_m,
        "volume_m3": volume_m3,
        "volume_status": "watertight mesh volume" if volume_m3 is not None else "unavailable; mesh is not watertight or calibration failed",
        "surface_area_m2": surface_area_m2,
        "surface_area_status": "estimated from reconstructed mesh" if surface_area_m2 is not None else "unavailable; mesh quality or calibration is insufficient",
        "calibration": calibration,
        "measurement_confidence": confidence,
        "images_used": registered_images,
        "mesh_quality": {key: metrics[key] for key in ("watertight", "vertex_count", "triangle_count")},
        "warnings": warnings,
    }
