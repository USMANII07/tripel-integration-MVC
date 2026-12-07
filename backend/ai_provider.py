from __future__ import annotations

import io
import logging
import os
import shutil
import time
import uuid
from pathlib import Path

import cv2
import httpx
import numpy as np
from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.concurrency import run_in_threadpool
from PIL import Image, ImageOps, UnidentifiedImageError

from providers import get_provider

router = APIRouter(tags=["AI camera to 3D"])
logger = logging.getLogger("vectorflow.ai_scan")
SCAN_DIRECTORY = Path(__file__).resolve().parent / ".scanner-data" / "ai-scans"
SCAN_DIRECTORY.mkdir(parents=True, exist_ok=True)
ALLOWED_FORMATS = {"JPEG", "PNG", "WEBP"}
ALLOWED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
MAX_IMAGES = 4
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_IMAGE_PIXELS = 50_000_000
JOB_TIMEOUT_SECONDS = 5 * 60
FILE_RETENTION_SECONDS = 24 * 60 * 60
_scans: dict[str, dict] = {}
_jobs: dict[str, dict] = {}


def _cleanup_expired_scans() -> None:
    cutoff = time.time() - FILE_RETENTION_SECONDS
    for scan_id, scan in list(_scans.items()):
        if scan["created_at"] < cutoff:
            shutil.rmtree(scan["directory"], ignore_errors=True)
            _scans.pop(scan_id, None)
            for job_id in scan.get("job_ids", []):
                _jobs.pop(job_id, None)
    for directory in SCAN_DIRECTORY.iterdir():
        if directory.is_dir() and directory.stat().st_mtime < cutoff:
            shutil.rmtree(directory, ignore_errors=True)


def _to_normalized_image(payload: bytes) -> tuple[bytes, str, int, int]:
    try:
        with Image.open(io.BytesIO(payload)) as source:
            image_format = source.format
            if image_format not in ALLOWED_FORMATS:
                raise HTTPException(status_code=415, detail="Use a valid JPG, JPEG, PNG, or WEBP image.")
            if source.width < 32 or source.height < 32 or source.width * source.height > MAX_IMAGE_PIXELS:
                raise HTTPException(status_code=422, detail="Image dimensions must be at least 32×32 and no more than 50 megapixels.")
            image = ImageOps.exif_transpose(source).convert("RGB")
            image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
            width, height = image.size
            if width < 32 or height < 32 or width * height > MAX_IMAGE_PIXELS:
                raise HTTPException(status_code=422, detail="Image dimensions must be at least 32×32 and below the provider pixel limit.")
            buffer = io.BytesIO()
            image.save(buffer, format="JPEG", quality=94, optimize=True)
            return buffer.getvalue(), "image/jpeg", width, height
    except (UnidentifiedImageError, OSError) as error:
        raise HTTPException(status_code=422, detail="The uploaded file is not a valid supported image.") from error


def _process_image(source_path: Path, output_path: Path) -> dict:
    try:
        from rembg import remove
    except ImportError as error:
        raise RuntimeError("Background removal is not installed. Install backend requirements including rembg, then restart the backend.") from error

    with Image.open(source_path) as image:
        image = ImageOps.exif_transpose(image).convert("RGB")
        image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
        source = io.BytesIO()
        image.save(source, format="PNG", optimize=True)
        rgba_bytes = remove(source.getvalue())

    with Image.open(io.BytesIO(rgba_bytes)) as cutout:
        cutout = cutout.convert("RGBA")
        alpha = np.asarray(cutout.getchannel("A"))
        mask = alpha > 16
        foreground_ratio = float(mask.mean())
        if mask.any():
            ys, xs = np.where(mask)
            bounds = (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)
        else:
            bounds = None
        cutout.save(output_path, format="PNG", optimize=True)
        width, height = cutout.size
    return {
        "width": width,
        "height": height,
        "foreground_ratio": foreground_ratio,
        "foreground_bounds": bounds,
    }


def _image_quality_warnings(image_path: Path, foreground_ratio: float) -> list[str]:
    image = cv2.imread(str(image_path), cv2.IMREAD_GRAYSCALE)
    if image is None:
        return ["Image quality could not be checked."]
    warnings = []
    small = cv2.resize(image, (min(256, image.shape[1]), min(256, image.shape[0])))
    blur_variance = float(cv2.Laplacian(small, cv2.CV_64F).var())
    brightness = float(np.mean(small))
    if blur_variance < 55:
        warnings.append("The main image may be blurry. Use a sharp, steady photo for a better model.")
    if brightness < 42:
        warnings.append("The main image is quite dark. Add even lighting before generating.")
    elif brightness > 225:
        warnings.append("The main image may be overexposed. Reduce glare and try again.")
    if min(image.shape[:2]) < 512:
        warnings.append("The main image is below 512 pixels on its short side; a higher-resolution image is recommended.")
    if foreground_ratio < 0.30:
        warnings.append("The isolated object fills less than 30% of the frame. Move closer and recapture for more detail.")
    return warnings


def _aruco_marker_pixels(image_path: Path, marker_id: int = 0) -> float | None:
    aruco = getattr(cv2, "aruco", None)
    if aruco is None:
        return None
    image = cv2.imread(str(image_path))
    if image is None:
        return None
    dictionary = aruco.getPredefinedDictionary(aruco.DICT_4X4_50)
    if hasattr(aruco, "ArucoDetector"):
        corners, ids, _ = aruco.ArucoDetector(dictionary, aruco.DetectorParameters()).detectMarkers(image)
    else:
        corners, ids, _ = aruco.detectMarkers(image, dictionary, parameters=aruco.DetectorParameters_create())
    if ids is None or marker_id not in ids.flatten().tolist():
        return None
    points = corners[ids.flatten().tolist().index(marker_id)].reshape(4, 2)
    edge_lengths = [float(np.linalg.norm(points[index] - points[(index + 1) % 4])) for index in range(4)]
    return float(np.mean(edge_lengths))


def _reference_card_pixels(image_path: Path, reference_kind: str) -> tuple[float, float] | None:
    image = cv2.imread(str(image_path), cv2.IMREAD_GRAYSCALE)
    if image is None:
        return None
    blurred = cv2.GaussianBlur(image, (5, 5), 0)
    edges = cv2.Canny(blurred, 50, 150)
    contours, _ = cv2.findContours(edges, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    candidates = []
    image_area = image.shape[0] * image.shape[1]
    expected_ratio = 85.60 / 53.98 if reference_kind == "card" else 297 / 210
    for contour in contours:
        perimeter = cv2.arcLength(contour, True)
        polygon = cv2.approxPolyDP(contour, 0.025 * perimeter, True)
        area = cv2.contourArea(polygon)
        if len(polygon) != 4 or area < image_area * 0.005 or area > image_area * 0.7:
            continue
        points = polygon.reshape(4, 2).astype(np.float32)
        lengths = [float(np.linalg.norm(points[index] - points[(index + 1) % 4])) for index in range(4)]
        short_edge = (lengths[0] + lengths[2]) / 2
        long_edge = (lengths[1] + lengths[3]) / 2
        if short_edge > long_edge:
            short_edge, long_edge = long_edge, short_edge
        ratio = long_edge / max(short_edge, 1)
        if abs(ratio - expected_ratio) / expected_ratio < 0.25:
            candidates.append((area, short_edge, long_edge))
    if not candidates:
        return None
    _, short_edge, long_edge = max(candidates)
    return short_edge, long_edge


def _calibrate_from_reference(
    method: str,
    axis: str,
    params: dict,
    source_path: Path,
    main_image_info: dict,
) -> tuple[dict, list[str]]:
    warnings: list[str] = []
    if method == "none":
        return {"calibrated": False, "method": "none", "axis": None, "known_dimension_m": None}, warnings
    if axis not in {"x", "y", "z"}:
        return {"calibrated": False, "method": method, "axis": None, "known_dimension_m": None}, ["Choose an X, Y, or Z model axis for the scale reference."]
    if method == "known_dimension":
        try:
            value = float(params.get("known_value", ""))
        except (TypeError, ValueError):
            value = 0
        unit = params.get("known_unit", "cm")
        factor = {"mm": 0.001, "cm": 0.01, "m": 1}.get(unit)
        if value <= 0 or factor is None:
            return {"calibrated": False, "method": method, "axis": axis, "known_dimension_m": None}, ["Enter a positive known dimension and a supported unit."]
        return {"calibrated": True, "method": "known_dimension", "axis": axis, "known_dimension_m": value * factor}, warnings

    foreground = main_image_info.get("foreground_bounds")
    if not foreground:
        return {"calibrated": False, "method": method, "axis": axis, "known_dimension_m": None}, ["The object outline was not isolated well enough to estimate its reference dimension."]
    left, top, right, bottom = foreground
    object_pixels = (right - left) if axis in {"x", "y"} else (bottom - top)
    if axis == "y":
        warnings.append("The model depth axis is estimated from a single view's horizontal span and can be less reliable.")

    if method == "aruco":
        try:
            marker_size_mm = float(params.get("marker_size_mm", ""))
        except (TypeError, ValueError):
            marker_size_mm = 0
        marker_pixels = _aruco_marker_pixels(source_path)
        if marker_size_mm <= 0 or marker_pixels is None:
            return {"calibrated": False, "method": method, "axis": axis, "known_dimension_m": None}, warnings + ["ArUco marker 0 was not detected. Keep it visible beside the object and enter its printed black-square size."]
        dimension_m = object_pixels / marker_pixels * marker_size_mm / 1000
        warnings.append("ArUco scale assumes the marker and measured object span lie on the same plane and remain similarly oriented to the camera.")
        return {"calibrated": True, "method": "aruco", "axis": axis, "known_dimension_m": dimension_m, "marker_size_mm": marker_size_mm}, warnings

    if method in {"card", "a4"}:
        detected = _reference_card_pixels(source_path, method)
        if detected is None:
            label = "standard card" if method == "card" else "A4 sheet"
            return {"calibrated": False, "method": method, "axis": axis, "known_dimension_m": None}, warnings + [f"Could not detect a {label} quadrilateral. Keep the whole reference visible and try again."]
        short_pixels, long_pixels = detected
        edge = params.get("reference_edge", "long")
        if method == "card":
            reference_pixels, reference_mm = (long_pixels, 85.60) if edge == "long" else (short_pixels, 53.98)
        else:
            reference_pixels, reference_mm = (long_pixels, 297) if edge == "long" else (short_pixels, 210)
        dimension_m = object_pixels / reference_pixels * reference_mm / 1000
        warnings.append("Reference-object scale assumes the measured object span and reference edge lie on the same plane.")
        return {"calibrated": True, "method": method, "axis": axis, "known_dimension_m": dimension_m, "reference_edge": edge}, warnings

    return {"calibrated": False, "method": method, "axis": axis, "known_dimension_m": None}, ["Unknown scale-calibration method."]


def _scan_payload(scan: dict) -> dict:
    return {
        "scan_id": scan["id"],
        "image_count": len(scan["images"]),
        "status": scan["status"],
    }


def _job_payload(job: dict) -> dict:
    remaining = max(0, int(job.get("next_poll_at", 0) - time.monotonic() + 0.99))
    return {
        "job_id": job["id"],
        "scan_id": job["scan_id"],
        "status": job["status"],
        "stage": job["stage"],
        "progress": job["progress"],
        "retry_after": remaining,
        "error": job.get("error"),
        "provider": job["provider"],
        "calibration": job.get("calibration"),
        "image_count": job.get("image_count"),
    }


@router.get("/api/scan/health")
def ai_scan_health() -> dict:
    provider_name = os.environ.get("AI_PROVIDER", "meshy").strip().lower()
    key_configured = bool(os.environ.get("MESHY_API_KEY", "").strip()) if provider_name == "meshy" else False
    return {"provider": provider_name, "api_key_configured": key_configured, "ready": key_configured}


@router.post("/api/scan/upload", status_code=201)
async def upload_scan_images(images: list[UploadFile] = File(...)) -> dict:
    _cleanup_expired_scans()
    if not 1 <= len(images) <= MAX_IMAGES:
        raise HTTPException(status_code=422, detail="Upload one main image and up to three extra angles. Meshy accepts at most four views per model.")

    scan_id = uuid.uuid4().hex
    scan_directory = SCAN_DIRECTORY / scan_id
    scan_directory.mkdir(parents=True)
    stored_images = []
    total_bytes = 0
    try:
        for index, upload in enumerate(images):
            extension = Path(upload.filename or "").suffix.lower()
            if extension not in ALLOWED_EXTENSIONS:
                raise HTTPException(status_code=415, detail=f"{upload.filename} is not JPG, PNG, or WEBP.")
            payload = await upload.read(MAX_IMAGE_BYTES + 1)
            await upload.close()
            if not payload or len(payload) > MAX_IMAGE_BYTES:
                raise HTTPException(status_code=413, detail=f"Each image must be at most 10 MB ({upload.filename}).")
            total_bytes += len(payload)
            normalized, mime_type, width, height = _to_normalized_image(payload)
            source_path = scan_directory / f"source-{index:02d}.jpg"
            source_path.write_bytes(normalized)
            stored_images.append({
                "index": index,
                "source_path": source_path,
                "mime_type": mime_type,
                "width": width,
                "height": height,
                "original_name": Path(upload.filename or f"image-{index}.jpg").name,
                "cutout_path": None,
                "cutout_info": None,
            })
        if total_bytes > MAX_IMAGES * MAX_IMAGE_BYTES:
            raise HTTPException(status_code=413, detail="The combined image upload is too large.")
    except Exception:
        shutil.rmtree(scan_directory, ignore_errors=True)
        raise

    scan = {
        "id": scan_id,
        "directory": scan_directory,
        "created_at": time.time(),
        "status": "uploaded",
        "images": stored_images,
        "warnings": [],
        "calibration": {"calibrated": False, "method": "none", "axis": None, "known_dimension_m": None},
        "job_ids": [],
    }
    _scans[scan_id] = scan
    return _scan_payload(scan)


@router.post("/api/scan/{scan_id}/preprocess")
async def preprocess_scan(
    scan_id: str,
    calibration_method: str = Form("none"),
    calibration_axis: str = Form("x"),
    known_value: str = Form(""),
    known_unit: str = Form("cm"),
    marker_size_mm: str = Form("50"),
    reference_edge: str = Form("long"),
) -> dict:
    scan = _scans.get(scan_id)
    if not scan:
        raise HTTPException(status_code=404, detail="Scan images were not found. Upload them again.")
    if scan["status"] == "preprocessed":
        return {**_scan_payload(scan), "warnings": scan["warnings"], "calibration": scan["calibration"], "previews": [f"/api/scan/{scan_id}/preview/{i}" for i in range(len(scan["images"]))]}

    processed_infos = []
    try:
        for image in scan["images"]:
            cutout_path = scan["directory"] / f"cutout-{image['index']:02d}.png"
            info = await run_in_threadpool(_process_image, image["source_path"], cutout_path)
            image["cutout_path"] = cutout_path
            image["cutout_info"] = info
            processed_infos.append(info)
    except RuntimeError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error
    except Exception as error:
        raise HTTPException(status_code=500, detail=f"Background removal failed: {str(error)[:300]}") from error

    main_image = scan["images"][0]
    warnings = _image_quality_warnings(main_image["source_path"], processed_infos[0]["foreground_ratio"])
    params = {
        "known_value": known_value,
        "known_unit": known_unit,
        "marker_size_mm": marker_size_mm,
        "reference_edge": reference_edge,
    }
    calibration, scale_warnings = _calibrate_from_reference(
        calibration_method,
        calibration_axis,
        params,
        main_image["source_path"],
        processed_infos[0],
    )
    warnings.extend(scale_warnings)
    scan.update({"status": "preprocessed", "warnings": warnings, "calibration": calibration})
    return {
        **_scan_payload(scan),
        "warnings": warnings,
        "calibration": calibration,
        "images": [{"width": info["width"], "height": info["height"], "foreground_ratio": info["foreground_ratio"]} for info in processed_infos],
        "previews": [f"/api/scan/{scan_id}/preview/{i}" for i in range(len(scan["images"]))],
    }


@router.get("/api/scan/{scan_id}/preview/{image_index}")
def get_preprocessed_preview(scan_id: str, image_index: int) -> FileResponse:
    scan = _scans.get(scan_id)
    if not scan or image_index < 0 or image_index >= len(scan["images"]):
        raise HTTPException(status_code=404, detail="Cut-out preview not found.")
    cutout_path = scan["images"][image_index]["cutout_path"]
    if not cutout_path or not cutout_path.is_file():
        raise HTTPException(status_code=409, detail="Image preprocessing is not complete.")
    return FileResponse(cutout_path, media_type="image/png", headers={"Cache-Control": "no-store"})


@router.post("/api/scan/{scan_id}/generate", status_code=202)
async def generate_scan_model(scan_id: str) -> dict:
    scan = _scans.get(scan_id)
    if not scan:
        raise HTTPException(status_code=404, detail="Scan images were not found. Upload them again.")
    if scan["status"] != "preprocessed":
        raise HTTPException(status_code=409, detail="Preprocess the images and confirm the cut-out preview before generation.")
    try:
        provider = get_provider()
    except RuntimeError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error
    if len(scan["images"]) > provider.max_images:
        raise HTTPException(status_code=422, detail=f"{provider.name} supports at most {provider.max_images} images per object.")
    model_images = []
    for image in scan["images"]:
        if not image["cutout_path"] or not image["cutout_path"].is_file():
            raise HTTPException(status_code=409, detail="A cut-out image is missing. Preprocess the scan again.")
        payload = image["cutout_path"].read_bytes()
        if len(payload) > 20 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="A preprocessed image is too large for the selected AI provider.")
        model_images.append((payload, "image/png"))

    try:
        task = await provider.create_task(model_images)
    except httpx.TimeoutException as error:
        raise HTTPException(status_code=504, detail="The AI provider did not accept this scan before the request timed out.") from error
    except httpx.HTTPError as error:
        raise HTTPException(status_code=502, detail="Could not connect to the AI provider. Check backend network access.") from error
    except RuntimeError as error:
        detail = str(error)
        status_code = 503 if "setup required" in detail.lower() else 502
        raise HTTPException(status_code=status_code, detail=detail) from error

    job_id = uuid.uuid4().hex
    job = {
        "id": job_id,
        "scan_id": scan_id,
        "provider": provider.name,
        "provider_task_id": task.task_id,
        "status": "queued" if task.status in {"pending", "queued"} else "processing",
        "stage": "AI provider accepted the images",
        "progress": task.progress,
        "provider_retry_after": task.retry_after,
        "next_poll_at": time.monotonic() + task.retry_after,
        "created_at": time.monotonic(),
        "poll_errors": 0,
        "error": None,
        "calibration": scan["calibration"],
        "image_count": len(model_images),
        "directory": scan["directory"],
        "provider_instance": provider,
    }
    _jobs[job_id] = job
    scan["job_ids"].append(job_id)
    scan["status"] = "generating"
    logger.info("AI generation started provider=%s job_id=%s scan_id=%s image_count=%d", provider.name, job_id, scan_id, len(model_images))
    return _job_payload(job)


@router.get("/api/scan/jobs/{job_id}")
async def get_scan_job(job_id: str) -> dict:
    job = _jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Generation job not found or expired.")
    if job["status"] in {"succeeded", "failed", "canceled"}:
        return _job_payload(job)
    if time.monotonic() - job["created_at"] > JOB_TIMEOUT_SECONDS:
        try:
            await job["provider_instance"].cancel_task(job["provider_task_id"])
        except Exception:
            pass
        job.update({"status": "failed", "stage": "Generation timed out", "error": "AI generation exceeded the five-minute limit. Start a new scan to try again."})
        scan = _scans.get(job["scan_id"])
        if scan:
            scan["status"] = "preprocessed"
        return _job_payload(job)
    if time.monotonic() < job["next_poll_at"]:
        return _job_payload(job)

    retry_after = job["provider_retry_after"]
    job["next_poll_at"] = time.monotonic() + retry_after
    try:
        task = await job["provider_instance"].get_task(job["provider_task_id"])
        job["poll_errors"] = 0
        job["provider_retry_after"] = task.retry_after
        job["next_poll_at"] = time.monotonic() + task.retry_after
        job["progress"] = max(0, min(99, task.progress))
        if task.status in {"pending", "queued", "in_progress", "processing"}:
            job["status"] = "processing"
            job["stage"] = "Generating 3D model"
        elif task.status == "succeeded":
            if not task.glb_url:
                raise RuntimeError("The AI provider reported success without a GLB download URL.")
            job["stage"] = "Downloading and validating GLB"
            model_path = job["directory"] / "model.glb"
            await job["provider_instance"].download_glb(task.glb_url, model_path)
            job.update({"status": "succeeded", "stage": "Model ready", "progress": 100, "error": None})
            scan = _scans.get(job["scan_id"])
            if scan:
                scan["status"] = "succeeded"
            logger.info("AI generation complete provider=%s job_id=%s scan_id=%s", job["provider"], job_id, job["scan_id"])
        elif task.status in {"failed", "canceled", "cancelled"}:
            job.update({"status": "canceled" if task.status in {"canceled", "cancelled"} else "failed", "stage": "Provider generation failed", "error": task.error or "The AI provider did not complete the model."})
        else:
            job.update({"status": "failed", "stage": "Invalid provider status", "error": f"Unsupported AI provider status: {task.status}"})
    except httpx.TimeoutException:
        job["poll_errors"] += 1
        job["error"] = "AI provider status check timed out; the next check will retry."
        job["next_poll_at"] = time.monotonic() + max(5, retry_after)
    except httpx.HTTPError as error:
        job["poll_errors"] += 1
        job["error"] = f"AI provider request failed temporarily; retrying. {str(error)[:250]}"
        job["next_poll_at"] = time.monotonic() + max(5, retry_after)
    except RuntimeError as error:
        job.update({"status": "failed", "stage": "AI result could not be validated", "error": str(error)})
    if job["poll_errors"] >= 8 and job["status"] not in {"succeeded", "failed", "canceled"}:
        job.update({"status": "failed", "stage": "AI provider unavailable", "error": job["error"] or "Too many provider status errors."})
    if job["status"] in {"failed", "canceled"}:
        scan = _scans.get(job["scan_id"])
        if scan and scan["status"] == "generating":
            scan["status"] = "preprocessed"
    return _job_payload(job)


@router.get("/api/scan/jobs/{job_id}/model.glb")
def download_scan_model(job_id: str) -> FileResponse:
    job = _jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Generated model not found or expired.")
    model_path = job["directory"] / "model.glb"
    if job["status"] != "succeeded" or not model_path.is_file():
        raise HTTPException(status_code=409, detail="The generated GLB is not ready.")
    return FileResponse(model_path, media_type="model/gltf-binary", filename="vectorflow-ai-model.glb", headers={"Cache-Control": "no-store"})


@router.delete("/api/scan/jobs/{job_id}")
async def cancel_scan_job(job_id: str) -> dict:
    job = _jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Generation job not found or expired.")
    if job["status"] not in {"succeeded", "failed", "canceled"}:
        try:
            await job["provider_instance"].cancel_task(job["provider_task_id"])
        except Exception as error:
            logger.warning("Provider cancellation failed job_id=%s error=%s", job_id, str(error)[:200])
        job.update({"status": "canceled", "stage": "Generation canceled", "error": "Generation canceled by user."})
        scan = _scans.get(job["scan_id"])
        if scan and scan["status"] == "generating":
            scan["status"] = "preprocessed"
    return _job_payload(job)


@router.delete("/api/scan/{scan_id}")
async def delete_scan(scan_id: str) -> dict:
    scan = _scans.pop(scan_id, None)
    if not scan:
        raise HTTPException(status_code=404, detail="Scan not found or already removed.")
    for job_id in scan.get("job_ids", []):
        job = _jobs.get(job_id)
        if job and job["status"] not in {"succeeded", "failed", "canceled"}:
            try:
                await job["provider_instance"].cancel_task(job["provider_task_id"])
            except Exception:
                pass
            job.update({"status": "canceled", "stage": "Scan removed", "error": "Scan was removed."})
    shutil.rmtree(scan["directory"], ignore_errors=True)
    for job_id in scan.get("job_ids", []):
        _jobs.pop(job_id, None)
    return {"scan_id": scan_id, "status": "removed"}
