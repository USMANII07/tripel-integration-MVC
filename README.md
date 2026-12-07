# VECTORFLOW 3D

An interactive, browser-based 3D volume calculator for exploring triple integration. The project includes a real-world swimming pool simulator that connects changing dimensions to 3D geometry, integration limits, and volume.

## Features

- Calculate volumes for cylindrical, spherical, and Cartesian regions using composite Simpson integration.
- Inspect the calculated region in an interactive Three.js visualization and Plotly cross-sections.
- Adjust swimming pool length, width, and depth with synchronized sliders and number fields.
- View dynamically updated pool geometry, dimension labels, integral steps, volume, capacity, and surface area.
- Load pool presets, compare dimensions, display integration slices, and follow the guided demonstration.
- Use camera presets, fullscreen, and presentation mode for classroom demonstrations.
- Keep calculation history in browser local storage and export solution sheets as PDF.

## Technologies

- HTML5, CSS3, and vanilla JavaScript ES modules
- Three.js for 3D geometry and rendering
- Math.js for parsing and evaluating mathematical expressions
- Plotly.js for 2D cross-sections
- MathJax for mathematical notation support
- jsPDF for client-side PDF export

The frontend libraries are loaded from CDNs, so internet access is needed. The calculator and pool simulator run in the browser; the object scanning features also use the Python backend described below.

## Run locally

1. Open this repository folder in Visual Studio Code.
2. Open the root-level `index.html` with the Live Server extension, or serve the folder with any static HTTP server.
3. Use the address printed by the server (for Live Server, typically `http://127.0.0.1:5500/`).

The main entry page must remain at the repository root so relative `css/` and `js/` paths resolve correctly.

## GitHub Pages

1. Push the project to a GitHub repository.
2. In **Settings > Pages**, choose **Deploy from a branch**.
3. Select the branch containing the project and the `/ (root)` folder, then save.
4. Open the Pages URL shown by GitHub after deployment completes.

The site is static, so no server-side runtime or package installation is required.

## Triple integration model

For the pool, Cartesian coordinates use the region `0 <= x <= L`, `0 <= y <= W`, and `0 <= z <= D` with integrand `1`:

```text
V = integral(0..L) integral(0..W) integral(0..D) 1 dz dy dx
  = L * W * D
```

Capacity is `1000 * V` litres, and the water surface area is `L * W` square metres. Values are computed from the current inputs.

## Project structure

```text
index.html
css/
  style.css
  visualization.css
  swimming-pool.css
  scanner.css
js/
  main.js
  calculator.js
  integration.js
  examples.js
  solution.js
  storage.js
  visualization2d.js
  visualization3d.js
  swimming-pool.js
  scanner.js
backend/
  app.py
  reconstruction.py
  calibration.py
  measurements.py
  run.py
  ai_provider.py
  requirements.txt
.env.example
```

## Local 3D Object Scanner

The multi-view scanner uses the existing calculator Three.js canvas. Its images stay in the local FastAPI process; COLMAP reconstructs the geometry and Open3D creates the mesh. A printed ArUco marker can calibrate this scan. The separate AI Camera to 3D flow captures one main image and up to three additional angles. It preprocesses and previews background-removed images locally, then sends the confirmed cut-outs to Meshy only after the user clicks Generate. The Meshy key remains on the backend. The generated GLB is loaded into the same Three.js graph. AI dimensions and any mesh volume are estimates, not guaranteed physical measurements.

### Requirements

- Python 3.11 (recommended for current Open3D wheels).
- COLMAP with its command-line executable available on PATH for the multi-view photogrammetry workflow. Dense PatchMatch stereo generally requires a supported CUDA GPU and COLMAP built with CUDA.
- A Meshy API key for AI Camera to 3D. Meshy account plans and API usage credits apply to model generation.
- `rembg` downloads its ONNX background-removal model on first use; allow network access during the initial preprocessing run.
- A modern browser. Camera capture requires a secure context such as `localhost` or HTTPS. Image upload works without camera permission.

### Install the backend

From the repository root in PowerShell:

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r backend\requirements.txt
```

Install COLMAP for your operating system and add `colmap.exe` / `colmap` to PATH. If it is not on PATH, set the full executable path before starting the backend:

```powershell
$env:COLMAP_EXE = 'C:\path\to\COLMAP\colmap.exe'
```

The local photogrammetry scanner requires the OpenCV contrib build because it provides ArUco marker detection. The dependency file installs `opencv-contrib-python-headless`. The AI workflow also uses CPU `rembg` for background removal and needs extra disk space for its model cache.

### Configure Meshy AI generation

Create a Meshy account and an API key in its [Developer Platform API Keys page](https://www.meshy.ai/settings/api-keys). Meshy account plan requirements and API credit costs apply to model generation. The scanner uses Meshy Image to 3D v2 (`meshy-7.1`) and requests a textured GLB. It uses the image-to-3D endpoint for one view and the multi-image-to-3D endpoint for two to four views; Meshy allows at most four images per request. Provider code lives behind `backend/providers/base.py` so another provider can be added without putting provider logic in the UI. `auto_size` is disabled: without a calibration reference the viewer labels the bounding box and volume in relative model units. Calibration can use a known axis dimension, a detected standard card/A4 edge, or an ArUco marker. Reference-based calibration still has perspective and AI-shape uncertainty.

Copy `.env.example` to `.env`, then paste the key into `MESHY_API_KEY`:

```powershell
Copy-Item .env.example .env
notepad .env
```

The backend reads `.env` at startup. Never paste the key into frontend files, and restart the backend after changing it. If the key is missing, generation reports setup required instead of returning a fake model. Captured/uploaded images first go to the local backend for normalization, quality checks, background removal, and preview; they are sent to Meshy only when Generate is pressed.

The AI API routes are `GET /api/scan/health`, `POST /api/scan/upload`, `POST /api/scan/{scan_id}/preprocess`, `GET /api/scan/{scan_id}/preview/{image_index}`, `POST /api/scan/{scan_id}/generate`, `GET /api/scan/jobs/{job_id}`, `GET /api/scan/jobs/{job_id}/model.glb`, and DELETE routes for cancellation and cleanup. Uploads allow JPG/JPEG/PNG/WEBP, up to four images, and 10 MB per image. Temporary scan files are removed after 24 hours.

### Run both processes

Keep the backend terminal open:

```powershell
.\.venv\Scripts\Activate.ps1
python backend\run.py
```

In a second terminal, serve the project root (the import map and camera API require HTTP):

```powershell
python -m http.server 5500
```

Open `http://127.0.0.1:5500/`. The backend health endpoints are `http://127.0.0.1:8000/api/health` and `http://127.0.0.1:8000/api/scan/health`. For a frontend hosted on a different local origin, add that origin to the comma-separated `SCANNER_CORS_ORIGINS` environment variable before starting the backend. On a phone, camera access requires HTTPS. Serve the frontend over HTTPS and reverse-proxy its `/api` requests to the backend, or set `window.VECTORFLOW_API_BASE` before loading `js/scanner.js` to the HTTPS backend URL and allow the frontend origin with `SCANNER_CORS_ORIGINS`. The browser blocks camera access on an insecure LAN HTTP origin. Image upload remains available if camera permission is denied.

AI camera capture has a framing guide, rear/front camera selection, optional torch/tap focus where the browser exposes those controls, and sharpness/brightness/resolution warnings. Captured photos are JPEG frames; uploaded supported formats are normalized by the backend. Background removal is local and shown for review before generation. The known-dimension calibration is an explicit user-supplied model-axis estimate; card/A4 and ArUco options detect the reference in the main image and warn about their same-plane assumption. A single view does not reveal true depth, so all generated shape measurements remain estimates.

### Capture and calibration

1. Keep the object stationary on a surface with visible texture. Avoid plain, reflective, transparent, or moving subjects.
2. Enter the marker's black-square side length in millimetres and download its PDF. Print at 100% / actual size; do not use “fit to page”. Verify the printed black square with a ruler.
3. Place the marker beside the object on the same plane and keep it visible in multiple views.
4. Capture or upload about 30–50 sharp, overlapping JPG, PNG, or WEBP views while moving the camera around the stationary object. The backend accepts 8–100 images, with a 20 MB per-image limit.
5. Start reconstruction and wait for COLMAP and mesh generation to finish. A registered GLB appears in the existing 3D graph. Use drag, scroll, right-drag, the existing camera presets, fullscreen, and the scanner wireframe toggle to inspect it.

The backend rejects unsupported files and incomplete jobs. It reports blur warnings, image registration count, marker calibration status, mesh watertightness, and measurement confidence. A mesh volume is shown only when calibrated and watertight; surface area is withheld if the mesh is too small or calibration failed. Dimensions are calibrated axis-aligned bounding-box extents, so they describe the reconstructed model's X/Y/Z axes rather than guaranteed object-specific principal axes. Photogrammetry results depend on coverage, texture, lighting, marker visibility, and COLMAP registration quality.

Generated uploads, point clouds, meshes, AI GLBs, and reports are stored locally under `backend/.scanner-data/` and are excluded from Git. The AI source image is also sent to Meshy because the provider performs that reconstruction. Removing a completed model in the interface removes its local copy; the provider may retain its task and generated asset according to its account retention policy.

## Team

- Muhammad Usman Ali — F25BSE040
- Syed Wasi Termizi — F25BSE045

**University:** Salim Habib University<br>
**Department:** Software Engineering
