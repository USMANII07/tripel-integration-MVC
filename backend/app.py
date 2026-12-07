from __future__ import annotations

import io
import json
import os
import shutil
import threading
import uuid
from pathlib import Path

import cv2
import numpy as np
from fastapi import BackgroundTasks, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from PIL import Image, UnidentifiedImageError
from reportlab.lib.units import mm
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas as pdf_canvas

from reconstruction import ScanCancelled, run_reconstruction
from ai_provider import router as ai_provider_router

BASE_DIRECTORY = Path(__file__).resolve().parent
JOB_DIRECTORY = BASE_DIRECTORY / ".scanner-data" / "jobs"
JOB_DIRECTORY.mkdir(parents=True, exist_ok=True)
ALLOWED_FORMATS = {"JPEG", "PNG", "WEBP"}
ALLOWED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}
MAX_IMAGES = 100
MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_TOTAL_BYTES = 500 * 1024 * 1024

app = FastAPI(title="VECTORFLOW 3D Local Reconstruction API", version="1.0.0")
app.include_router(ai_provider_router)
allowed_origins = [
    origin.strip()
    for origin in os.environ.get(
        "SCANNER_CORS_ORIGINS",
        "http://127.0.0.1:5500,http://localhost:5500,http://127.0.0.1:8000,http://localhost:8000,http://127.0.0.1:8080,http://localhost:8080",
    ).split(",")
    if origin.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)
_jobs: dict[str, dict] = {}
_cancel_events: dict[str, threading.Event] = {}
_jobs_lock = threading.Lock()


def colmap_executable() -> str | None:
    configured = os.environ.get("COLMAP_EXE")
    if configured and Path(configured).is_file():
        return configured
    return shutil.which("colmap")


def update_job(job_id: str, stage: str, progress: int) -> None:
    with _jobs_lock:
        if job_id in _jobs and _jobs[job_id]["status"] == "running":
            _jobs[job_id]["stage"] = stage
            _jobs[job_id]["progress"] = progress


def process_job(job_id: str, marker_size_mm: float, executable: str) -> None:
    with _jobs_lock:
        _jobs[job_id]["status"] = "running"
        _jobs[job_id]["stage"] = "Starting local reconstruction"
    try:
        result = run_reconstruction(
            job_id,
            JOB_DIRECTORY / job_id,
            marker_size_mm,
            executable,
            lambda stage, progress: update_job(job_id, stage, progress),
            _cancel_events[job_id],
        )
        with _jobs_lock:
            if _jobs[job_id]["status"] == "cancelled":
                return
            _jobs[job_id].update({"status": "complete", "stage": "Complete", "progress": 100, "result": result})
            (JOB_DIRECTORY / job_id / "report.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    except ScanCancelled:
        with _jobs_lock:
            _jobs[job_id].update({"status": "cancelled", "stage": "Cancelled", "error": "Scan cancelled by user."})
    except Exception as error:
        with _jobs_lock:
            _jobs[job_id].update({"status": "failed", "stage": "Failed", "error": str(error)})


def public_job(job_id: str) -> dict:
    job = _jobs[job_id]
    return {key: job[key] for key in ("id", "status", "stage", "progress", "error", "result") if key in job}


def require_job(job_id: str) -> dict:
    job = _jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Scan job not found or already removed.")
    return job


@app.get("/api/health")
def health() -> dict:
    executable = colmap_executable()
    return {
        "status": "ready" if executable else "setup_required",
        "colmap_available": bool(executable),
        "colmap_executable": executable,
        "aruco_available": hasattr(cv2, "aruco"),
        "ai_provider": "Meshy",
        "ai_provider_configured": bool(os.environ.get("MESHY_API_KEY")),
    }


@app.get("/api/calibration-marker")
def calibration_marker(size_mm: float = 50) -> Response:
    if not 10 <= size_mm <= 500:
        raise HTTPException(status_code=422, detail="Marker side length must be 10?500 mm.")
    aruco = getattr(cv2, "aruco", None)
    if aruco is None:
        raise HTTPException(status_code=503, detail="ArUco is unavailable. Install opencv-contrib-python-headless.")
    dictionary = aruco.getPredefinedDictionary(aruco.DICT_4X4_50)
    pixels = 1200
    if hasattr(aruco, "generateImageMarker"):
        marker = aruco.generateImageMarker(dictionary, 0, pixels)
    else:
        marker = np.zeros((pixels, pixels), dtype=np.uint8)
        aruco.drawMarker(dictionary, 0, pixels, marker, 1)
    ok, encoded = cv2.imencode(".png", marker)
    if not ok:
        raise HTTPException(status_code=500, detail="Could not generate the ArUco marker image.")

    quiet_zone = 10 * mm
    label_height = 8 * mm
    marker_points = size_mm * mm
    page_width = marker_points + quiet_zone * 2
    page_height = marker_points + quiet_zone * 2 + label_height
    output = io.BytesIO()
    pdf = pdf_canvas.Canvas(output, pagesize=(page_width, page_height), pageCompression=1)
    pdf.setFillColorRGB(1, 1, 1)
    pdf.rect(0, 0, page_width, page_height, stroke=0, fill=1)
    pdf.drawImage(ImageReader(io.BytesIO(encoded.tobytes())), quiet_zone, quiet_zone + label_height, width=marker_points, height=marker_points, preserveAspectRatio=True, mask="auto")
    pdf.setFillColorRGB(0, 0, 0)
    pdf.setFont("Helvetica", 7)
    pdf.drawCentredString(page_width / 2, 5 * mm, f"ArUco 4x4_50 ? ID 0 ? black square {size_mm:g} mm ? print at 100%")
    pdf.showPage()
    pdf.save()
    return Response(output.getvalue(), media_type="application/pdf", headers={"Content-Disposition": f"attachment; filename=vectorflow-aruco-marker-0-{size_mm:g}mm.pdf"})

@app.post("/api/scans", status_code=202)
async def create_scan(
    background_tasks: BackgroundTasks,
    marker_size_mm: float = Form(...),
    images: list[UploadFile] = File(...),
) -> dict:
    executable = colmap_executable()
    if not executable:
        raise HTTPException(status_code=503, detail="COLMAP was not found. Install COLMAP and add its executable to PATH or set COLMAP_EXE, then restart the local backend.")
    if not 10 <= marker_size_mm <= 500:
        raise HTTPException(status_code=422, detail="Marker side length must be between 10 and 500 millimetres.")
    if len(images) < 8:
        raise HTTPException(status_code=422, detail="At least 8 images are required. Use 30–50 overlapping photos for better reconstruction.")
    if len(images) > MAX_IMAGES:
        raise HTTPException(status_code=413, detail=f"A scan can contain at most {MAX_IMAGES} images.")

    job_id = uuid.uuid4().hex
    job_path = JOB_DIRECTORY / job_id
    image_directory = job_path / "images"
    image_directory.mkdir(parents=True)
    total_bytes = 0
    try:
        for index, upload in enumerate(images):
            extension = Path(upload.filename or "").suffix.lower()
            if extension not in ALLOWED_EXTENSIONS:
                raise HTTPException(status_code=415, detail=f"Unsupported image format for {upload.filename}. Use JPG, PNG, or WEBP.")
            payload = await upload.read(MAX_IMAGE_BYTES + 1)
            if not payload or len(payload) > MAX_IMAGE_BYTES:
                raise HTTPException(status_code=413, detail=f"Each image must be non-empty and no larger than 20 MB ({upload.filename}).")
            total_bytes += len(payload)
            if total_bytes > MAX_TOTAL_BYTES:
                raise HTTPException(status_code=413, detail="The scan upload is larger than 500 MB.")
            try:
                with Image.open(io.BytesIO(payload)) as image:
                    if image.format not in ALLOWED_FORMATS:
                        raise HTTPException(status_code=415, detail=f"Unsupported image format for {upload.filename}. Use JPG, PNG, or WEBP.")
                    image.verify()
            except (UnidentifiedImageError, OSError) as error:
                raise HTTPException(status_code=422, detail=f"{upload.filename} is not a valid image file.") from error
            safe_name = f"{index:04d}{extension}"
            (image_directory / safe_name).write_bytes(payload)
            await upload.close()
    except Exception:
        shutil.rmtree(job_path, ignore_errors=True)
        raise

    with _jobs_lock:
        _jobs[job_id] = {"id": job_id, "status": "queued", "stage": "Queued", "progress": 0, "error": None, "result": None}
        _cancel_events[job_id] = threading.Event()
    background_tasks.add_task(process_job, job_id, marker_size_mm, executable)
    return {"id": job_id, "status": "queued", "stage": "Queued", "progress": 0}


@app.get("/api/scans/{job_id}")
def scan_status(job_id: str) -> dict:
    require_job(job_id)
    with _jobs_lock:
        return public_job(job_id)


@app.delete("/api/scans/{job_id}")
def cancel_scan(job_id: str) -> dict:
    job = require_job(job_id)
    if job["status"] in {"queued", "running"}:
        _cancel_events[job_id].set()
        with _jobs_lock:
            job.update({"status": "cancelled", "stage": "Cancelled", "error": "Scan cancelled by user."})
    shutil.rmtree(JOB_DIRECTORY / job_id, ignore_errors=True)
    return {"id": job_id, "status": "removed" if job["status"] == "complete" else "cancelled"}


@app.get("/api/scans/{job_id}/model")
def download_model(job_id: str) -> FileResponse:
    job = require_job(job_id)
    path = JOB_DIRECTORY / job_id / "model.glb"
    if job["status"] != "complete" or not path.is_file():
        raise HTTPException(status_code=409, detail="The reconstructed GLB is not ready.")
    return FileResponse(path, media_type="model/gltf-binary", filename="vectorflow-scan.glb", headers={"Cache-Control": "no-store"})


@app.get("/api/scans/{job_id}/report")
def download_report(job_id: str) -> FileResponse:
    job = require_job(job_id)
    path = JOB_DIRECTORY / job_id / "report.json"
    if job["status"] != "complete" or not path.is_file():
        raise HTTPException(status_code=409, detail="The measurement report is not ready.")
    return FileResponse(path, media_type="application/json", filename="vectorflow-measurement-report.json")


@app.on_event("shutdown")
def stop_jobs() -> None:
    for event in _cancel_events.values():
        event.set()
