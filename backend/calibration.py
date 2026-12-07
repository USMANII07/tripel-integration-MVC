from __future__ import annotations

import itertools
import math
from pathlib import Path

import cv2
import numpy as np


def _camera_matrix(model: str, params: list[float]) -> tuple[np.ndarray, np.ndarray]:
    if model == "SIMPLE_PINHOLE":
        focal, cx, cy = params[:3]
        fx = fy = focal
        distortion = np.zeros((5, 1), dtype=np.float64)
    elif model == "PINHOLE":
        fx, fy, cx, cy = params[:4]
        distortion = np.zeros((5, 1), dtype=np.float64)
    elif model in {"SIMPLE_RADIAL", "RADIAL"}:
        focal, cx, cy = params[:3]
        fx = fy = focal
        radial = params[3:5]
        distortion = np.array([*radial, 0.0, 0.0, 0.0], dtype=np.float64)
    elif model in {"OPENCV", "FULL_OPENCV"}:
        fx, fy, cx, cy = params[:4]
        distortion = np.array(params[4:12] or [0, 0, 0, 0, 0], dtype=np.float64)
    else:
        raise ValueError(f"Unsupported COLMAP camera model for calibration: {model}")

    matrix = np.array([[fx, 0, cx], [0, fy, cy], [0, 0, 1]], dtype=np.float64)
    return matrix, distortion.reshape(-1, 1)


def load_colmap_text_model(model_path: Path) -> tuple[dict[int, dict], list[dict]]:
    cameras: dict[int, dict] = {}
    with (model_path / "cameras.txt").open(encoding="utf-8") as stream:
        for row in stream:
            if not row.strip() or row.startswith("#"):
                continue
            parts = row.split()
            camera_id, model = int(parts[0]), parts[1]
            width, height = int(parts[2]), int(parts[3])
            cameras[camera_id] = {
                "model": model,
                "width": width,
                "height": height,
                "params": [float(value) for value in parts[4:]],
            }

    images: list[dict] = []
    with (model_path / "images.txt").open(encoding="utf-8") as stream:
        lines = iter(stream)
        for row in lines:
            if not row.strip() or row.startswith("#"):
                continue
            parts = row.split()
            if len(parts) < 10:
                continue
            image_id = int(parts[0])
            qvec = np.array([float(value) for value in parts[1:5]], dtype=np.float64)
            tvec = np.array([float(value) for value in parts[5:8]], dtype=np.float64)
            camera_id = int(parts[8])
            name = " ".join(parts[9:])
            next(lines, "")  # 2D point observations line
            images.append({
                "image_id": image_id,
                "qvec": qvec,
                "tvec": tvec,
                "camera_id": camera_id,
                "name": name,
            })
    return cameras, images


def estimate_reconstruction_scale(
    image_directory: Path,
    model_path: Path,
    marker_size_mm: float,
    marker_id: int = 0,
) -> dict:
    cameras, images = load_colmap_text_model(model_path)
    warnings: list[str] = []
    matching_poses: list[tuple[np.ndarray, np.ndarray]] = []
    marker_by_image: dict[int, tuple[np.ndarray, np.ndarray]] = {}

    aruco = getattr(cv2, "aruco", None)
    if aruco is None:
        return {"calibrated": False, "marker_id": marker_id, "marker_size_mm": marker_size_mm, "observations": 0, "warnings": ["This OpenCV build has no ArUco module; install opencv-contrib-python-headless."]}
    dictionary = aruco.getPredefinedDictionary(aruco.DICT_4X4_50)
    if hasattr(aruco, "ArucoDetector"):
        detector = aruco.ArucoDetector(dictionary, aruco.DetectorParameters())
        detect = detector.detectMarkers
    else:
        parameters = aruco.DetectorParameters_create()
        detect = lambda image: aruco.detectMarkers(image, dictionary, parameters=parameters)
    half = marker_size_mm / 2000.0
    object_points = np.array([[-half, half, 0], [half, half, 0], [half, -half, 0], [-half, -half, 0]], dtype=np.float64)
    for image_record in images:
        camera = cameras.get(image_record["camera_id"])
        pixels = cv2.imread(str(image_directory / Path(image_record["name"]).name), cv2.IMREAD_GRAYSCALE)
        if camera is None or pixels is None:
            continue
        corners_list, ids, _ = detect(pixels)
        if ids is None or marker_id not in ids.flatten().tolist():
            continue
        marker_index = ids.flatten().tolist().index(marker_id)
        matrix, distortion = _camera_matrix(camera["model"], camera["params"])
        corners = corners_list[marker_index].reshape(4, 2).astype(np.float64)
        ok, rotation_vector, translation = cv2.solvePnP(object_points, corners, matrix, distortion, flags=cv2.SOLVEPNP_IPPE_SQUARE)
        if not ok:
            warnings.append(f"Marker pose could not be estimated in {image_record['name']}.")
            continue
        projected, _ = cv2.projectPoints(object_points, rotation_vector, translation, matrix, distortion)
        reprojection_error = float(np.mean(np.linalg.norm(projected.reshape(-1, 2) - corners, axis=1)))
        if reprojection_error > 4.0:
            warnings.append(f"Marker detection was unreliable in {image_record['name']} ({reprojection_error:.1f}px error).")
            continue
        rotation, _ = cv2.Rodrigues(rotation_vector)
        marker_center = -rotation.T @ translation.reshape(3)
        qw, qx, qy, qz = image_record["qvec"]
        colmap_rotation = np.array([
            [1 - 2*qy*qy - 2*qz*qz, 2*qx*qy - 2*qz*qw, 2*qx*qz + 2*qy*qw],
            [2*qx*qy + 2*qz*qw, 1 - 2*qx*qx - 2*qz*qz, 2*qy*qz - 2*qx*qw],
            [2*qx*qz - 2*qy*qw, 2*qy*qz + 2*qx*qw, 1 - 2*qx*qx - 2*qy*qy],
        ])
        colmap_center = -colmap_rotation.T @ image_record["tvec"]
        marker_by_image[image_record["image_id"]] = (marker_center, colmap_center)

    for first, second in itertools.combinations(marker_by_image.values(), 2):
        marker_distance = float(np.linalg.norm(first[0] - second[0]))
        reconstruction_distance = float(np.linalg.norm(first[1] - second[1]))
        if marker_distance > 0.005 and reconstruction_distance > 1e-6:
            matching_poses.append((np.array(marker_distance), np.array(reconstruction_distance)))

    if len(marker_by_image) < 3 or len(matching_poses) < 2:
        warnings.append("ArUco marker 0 was not detected with sufficient camera motion in at least three reconstructed views.")
        return {"calibrated": False, "marker_id": marker_id, "marker_size_mm": marker_size_mm, "observations": len(marker_by_image), "warnings": warnings}

    ratios = np.array([real / reconstructed for real, reconstructed in matching_poses], dtype=np.float64)
    median = float(np.median(ratios))
    deviations = np.abs(ratios - median) / max(median, 1e-12)
    inliers = ratios[deviations < 0.25]
    if len(inliers) < 2 or not math.isfinite(median) or median <= 0:
        warnings.append("Marker-based scale estimates were inconsistent across views; calibration was rejected.")
        return {"calibrated": False, "marker_id": marker_id, "marker_size_mm": marker_size_mm, "observations": len(marker_by_image), "warnings": warnings}

    scale_spread = float(np.median(np.abs(inliers - np.median(inliers))) / np.median(inliers))
    if scale_spread > 0.20:
        warnings.append("Marker-based scale estimates vary by more than 20% across views; calibration was rejected.")
        return {"calibrated": False, "marker_id": marker_id, "marker_size_mm": marker_size_mm, "observations": len(marker_by_image), "warnings": warnings}

    return {
        "calibrated": True,
        "marker_id": marker_id,
        "marker_size_mm": marker_size_mm,
        "observations": len(marker_by_image),
        "scale_m_per_colmap_unit": float(np.median(inliers)),
        "scale_relative_spread": scale_spread,
        "warnings": warnings,
    }
