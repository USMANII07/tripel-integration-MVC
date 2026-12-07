from __future__ import annotations

import importlib.util
import subprocess
import sys
from pathlib import Path

BACKEND_DIRECTORY = Path(__file__).resolve().parent
REQUIRED_MODULES = {
    "dotenv": "python-dotenv",
    "fastapi": "fastapi",
    "uvicorn": "uvicorn",
    "httpx": "httpx",
    "multipart": "python-multipart",
    "cv2": "opencv-contrib-python-headless",
    "open3d": "open3d",
    "numpy": "numpy",
    "PIL": "Pillow",
    "trimesh": "trimesh",
    "reportlab": "reportlab",
    "rembg": "rembg[cpu]",
}

missing = [package for module, package in REQUIRED_MODULES.items() if importlib.util.find_spec(module) is None]
if missing:
    print("VECTORFLOW scanner dependencies are missing: " + ", ".join(missing), file=sys.stderr)
    print("Install them with: python -m pip install -r backend/requirements.txt", file=sys.stderr)
    raise SystemExit(1)

from dotenv import load_dotenv

load_dotenv(BACKEND_DIRECTORY.parent / ".env")

command = [sys.executable, "-m", "uvicorn", "app:app", "--app-dir", str(BACKEND_DIRECTORY), "--host", "127.0.0.1", "--port", "8000"]
raise SystemExit(subprocess.call(command))
