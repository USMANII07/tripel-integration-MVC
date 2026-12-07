import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { applyModelScaleCalibration, clearScannerModel, measureLoadedModel, setScannerWireframe, showScannerModel, updateScannerUnit } from "./visualization3d.js";

const API_BASE = window.VECTORFLOW_API_BASE
    || (["localhost", "127.0.0.1"].includes(window.location.hostname) ? "http://127.0.0.1:8000" : window.location.origin);
const captureViews = [
    ["Front view", "Keep the object centered and include the calibration marker."],
    ["Front-left angle", "Move around the stationary object by a small, even step."],
    ["Left view", "Keep roughly 60–80% overlap with the previous frame."],
    ["Back-left angle", "Keep distance and focus steady; avoid motion blur."],
    ["Back view", "The object must stay still while the camera moves around it."],
    ["Back-right angle", "Keep the marker visible and avoid harsh reflections."],
    ["Right view", "Continue around the object with overlapping coverage."],
    ["Front-right angle", "Return toward the front from a slightly different height."],
    ["Top view", "Capture the top while keeping the object and marker in frame."],
    ["Intermediate angle", "Add another overlapping view anywhere coverage is sparse."],
];
const maxImages = 100;
const maxImageBytes = 20 * 1024 * 1024;
const images = [];
const loader = new GLTFLoader();
let guideIndex = 0;
let cameraStream = null;
let cameraFacing = "environment";
let activeJobId = null;
let pollTimer = null;
let latestResult = null;
let wireframe = false;
let aiCameraStream = null;
let aiFacingMode = "environment";
const aiPhotos = [];
let aiScanId = null;
let aiJobId = null;
let completedAiJobId = null;
let aiPollTimer = null;
let aiMeasurements = null;
let aiQualityAccepted = false;
let aiCalibration = { calibrated: false };
let aiTorchEnabled = false;

const byId = (id) => document.getElementById(id);
const message = (text, kind = "") => {
    const element = byId("scanner-message");
    element.textContent = text;
    element.className = `scanner-message ${kind ? `is-${kind}` : ""}`;
};

function renderGuidance() {
    const [title, note] = captureViews[guideIndex];
    byId("scanner-view-count").textContent = `VIEW ${guideIndex + 1} OF ${captureViews.length}`;
    byId("scanner-view-title").textContent = title;
    byId("scanner-view-note").textContent = note;
}

function renderGallery() {
    const gallery = byId("scanner-gallery");
    byId("scanner-image-count").textContent = String(images.length);
    byId("scanner-count-warning").textContent = images.length < 8
        ? "At least 8 images are required; 30–50 overlapping views are recommended."
        : images.length < 30
            ? "More views may improve reconstruction. Aim for 30–50 overlapping images."
            : images.length > 50
                ? "Good coverage. Remove blurred or duplicate photos before reconstructing."
                : "Good image count. Check that views overlap and stay in focus.";
    byId("scanner-start").disabled = images.length < 8 || Boolean(activeJobId);

    if (!images.length) {
        gallery.innerHTML = '<p class="scanner-empty">Your images will appear here.</p>';
        return;
    }

    gallery.replaceChildren(...images.map((entry, index) => {
        const item = document.createElement("div");
        item.className = "scanner-thumb";
        const image = document.createElement("img");
        image.src = entry.url;
        image.alt = `Scan capture ${index + 1}`;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "×";
        remove.title = `Remove image ${index + 1}`;
        remove.setAttribute("aria-label", `Remove image ${index + 1}`);
        remove.addEventListener("click", () => removeImage(entry.id));
        const count = document.createElement("span");
        count.textContent = `${index + 1}`;
        item.append(image, remove, count);
        return item;
    }));
}

function removeImage(id) {
    const index = images.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    URL.revokeObjectURL(images[index].url);
    images.splice(index, 1);
    renderGallery();
}

function addImage(file) {
    if (images.length >= maxImages) {
        message(`A scan can contain at most ${maxImages} images.`, "error");
        return false;
    }
    if (file.size > maxImageBytes) {
        message(`${file.name} is larger than 20 MB. Resize it or choose another image.`, "error");
        return false;
    }
    const allowedMime = ["image/jpeg", "image/png", "image/webp"];
    const allowedExtension = /\.(jpe?g|png|webp)$/i.test(file.name);
    if (!allowedMime.includes(file.type) && !allowedExtension) {
        message(`${file.name} is not a supported image. Use JPG, PNG, or WEBP.`, "error");
        return false;
    }
    images.push({ id: crypto.randomUUID(), file, url: URL.createObjectURL(file) });
    renderGallery();
    return true;
}

function stopCamera() {
    cameraStream?.getTracks().forEach((track) => track.stop());
    cameraStream = null;
    byId("scanner-video").srcObject = null;
    byId("scanner-camera-box").hidden = true;
}

async function openCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
        message("Camera access is unavailable in this browser or page context. Upload images instead.", "error");
        return;
    }
    stopCamera();
    try {
        cameraStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: cameraFacing }, width: { ideal: 1920 }, height: { ideal: 1080 } },
            audio: false,
        });
        const video = byId("scanner-video");
        video.srcObject = cameraStream;
        byId("scanner-camera-box").hidden = false;
        await video.play();
        message("Camera ready. Keep the object stationary and move the camera between captures.");
    } catch (error) {
        stopCamera();
        message(error.name === "NotAllowedError" || error.name === "SecurityError"
            ? "Camera permission was denied. Allow camera access or upload images instead."
            : "No camera is available. Check the camera connection or upload images instead.", "error");
    }
}

async function capturePhoto() {
    const video = byId("scanner-video");
    if (!video.videoWidth) {
        message("Wait for the camera preview before capturing.", "error");
        return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.94));
    if (!blob) {
        message("The camera frame could not be captured. Please try again.", "error");
        return;
    }
    const file = new File([blob], `vectorflow-capture-${Date.now()}.jpg`, { type: "image/jpeg" });
    if (addImage(file)) {
        guideIndex = (guideIndex + 1) % captureViews.length;
        renderGuidance();
        message(`Capture saved (${images.length}). Continue with the next suggested angle.`);
    }
}

function setProgress(value, stage) {
    const percent = Math.max(0, Math.min(100, Number(value) || 0));
    byId("scanner-progress-bar").value = percent;
    byId("scanner-progress-value").textContent = `${Math.round(percent)}%`;
    byId("scanner-progress-stage").textContent = stage || "Reconstruction in progress…";
}

async function readError(response) {
    try {
        const data = await response.json();
        return data.detail || data.message || `Request failed (${response.status}).`;
    } catch {
        return `Request failed (${response.status}).`;
    }
}

async function startReconstruction() {
    if (images.length < 8) {
        message("Add at least 8 clear, overlapping photos before reconstruction. 30–50 are recommended.", "error");
        return;
    }
    const markerSize = Number(byId("scanner-marker-size").value);
    if (!Number.isFinite(markerSize) || markerSize < 10 || markerSize > 500) {
        message("Enter the printed marker side length between 10 and 500 millimetres.", "error");
        return;
    }

    byId("scanner-results").hidden = true;
    byId("scanner-progress").hidden = false;
    byId("scanner-cancel").hidden = false;
    byId("scanner-start").disabled = true;
    setProgress(2, "Uploading images to the local reconstruction service…");
    message("Sending image files to the local backend. Nothing is uploaded to a hosted service.");

    const form = new FormData();
    form.append("marker_size_mm", String(markerSize));
    images.forEach(({ file }) => form.append("images", file, file.name));

    try {
        const response = await fetch(`${API_BASE}/api/scans`, { method: "POST", body: form });
        if (!response.ok) throw new Error(await readError(response));
        const job = await response.json();
        activeJobId = job.id;
        await pollJob(job.id);
    } catch (error) {
        const failedJobId = activeJobId;
        activeJobId = null;
        if (failedJobId) fetch(`${API_BASE}/api/scans/${failedJobId}`, { method: "DELETE" }).catch(() => {});
        byId("scanner-cancel").hidden = true;
        byId("scanner-progress").hidden = true;
        renderGallery();
        message(error instanceof TypeError
            ? `Could not reach the local backend at ${API_BASE}. Follow README.md to install and start FastAPI and COLMAP.`
            : error.message, "error");
    }
}

async function pollJob(jobId) {
    while (activeJobId === jobId) {
        const response = await fetch(`${API_BASE}/api/scans/${jobId}`);
        if (!response.ok) throw new Error(await readError(response));
        const job = await response.json();
        setProgress(job.progress, job.stage);
        if (job.status === "failed") throw new Error(job.error || "Reconstruction failed.");
        if (job.status === "cancelled") throw new Error("Scan cancelled.");
        if (job.status === "complete") {
            latestResult = { ...job.result, job_id: jobId };
            await loadCompletedModel(jobId, latestResult);
            activeJobId = null;
            byId("scanner-cancel").hidden = true;
            byId("scanner-start").disabled = false;
            message("Reconstruction complete. The generated mesh is displayed in the existing 3D graph.", "success");
            return;
        }
        await new Promise((resolve) => { pollTimer = setTimeout(resolve, 1800); });
    }
}

async function loadCompletedModel(jobId, result) {
    byId("scanner-progress-stage").textContent = "Loading reconstructed GLB into the existing 3D graph…";
    const gltf = await loader.loadAsync(`${API_BASE}/api/scans/${jobId}/model`);
    byId("ai-results").hidden = true;
    wireframe = false;
    showScannerModel(gltf.scene, result, byId("scanner-units").value);
    setScannerWireframe(false);
    byId("scanner-wireframe").textContent = "Wireframe mode";
    byId("ai-wireframe").textContent = "Wireframe mode";
    renderResults(result, jobId);
    byId("scanner-results").hidden = false;
    document.querySelector("#stage-shell").scrollIntoView({ behavior: "smooth", block: "center" });
}

function formatMeasurement(value, unit, digits = 4) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "Unavailable";
    const factor = unit === "mm" ? 1000 : unit === "cm" ? 100 : 1;
    return `${(Number(value) * factor).toPrecision(digits)} ${unit}`;
}

function renderResults(result, jobId) {
    const unit = byId("scanner-units").value;
    const dimensions = result.dimensions_m;
    const volumeUnit = unit === "mm" ? "mm³" : unit === "cm" ? "cm³" : "m³";
    const volumeFactor = unit === "mm" ? 1e9 : unit === "cm" ? 1e6 : 1;
    const values = [
        ["LENGTH · X", dimensions ? formatMeasurement(dimensions.length, unit) : "Uncalibrated"],
        ["WIDTH · Y", dimensions ? formatMeasurement(dimensions.width, unit) : "Uncalibrated"],
        ["HEIGHT · Z", dimensions ? formatMeasurement(dimensions.height, unit) : "Uncalibrated"],
        ["MESH VOLUME", result.volume_m3 === null ? "Unavailable" : `${(result.volume_m3 * volumeFactor).toPrecision(4)} ${volumeUnit}`],
        ["SURFACE AREA", result.surface_area_m2 === null ? "Unavailable" : `${(result.surface_area_m2 * (unit === "mm" ? 1e6 : unit === "cm" ? 1e4 : 1)).toPrecision(4)} ${unit}²`],
        ["IMAGES USED", String(result.images_used)],
    ];
    byId("scanner-measurements").replaceChildren(...values.map(([label, value]) => {
        const card = document.createElement("div");
        card.className = "scanner-measurement";
        const name = document.createElement("span");
        name.textContent = label;
        const measurement = document.createElement("b");
        measurement.textContent = value;
        card.append(name, measurement);
        return card;
    }));
    byId("scanner-result-status").textContent = result.reconstruction_status || "Complete";
    const calibration = result.calibration;
    byId("scanner-quality").textContent = [
        `Calibration: ${calibration.calibrated ? `calibrated (${calibration.marker_id}, ${calibration.marker_size_mm} mm marker; ${calibration.observations} views)` : "not calibrated; dimensions and volume are not presented as real-world measurements"}.`,
        `Measurement confidence: ${result.measurement_confidence || "not rated"}.`,
        `Volume status: ${result.volume_status || "unavailable"}.`,
        `Surface area status: ${result.surface_area_status || "unavailable"}.`,
        ...(result.warnings || []),
    ].join(" ");
    byId("scanner-download-model").href = `${API_BASE}/api/scans/${jobId}/model`;
    byId("scanner-download-report").href = `${API_BASE}/api/scans/${jobId}/report`;
}

async function cancelScan() {
    if (!activeJobId) return;
    const id = activeJobId;
    activeJobId = null;
    clearTimeout(pollTimer);
    try { await fetch(`${API_BASE}/api/scans/${id}`, { method: "DELETE" }); } catch { /* The local job may already have ended. */ }
    byId("scanner-cancel").hidden = true;
    byId("scanner-progress").hidden = true;
    renderGallery();
    message("Scan cancelled. Your captured images are still available.");
}

function resetScanner(clearImages = true) {
    if (activeJobId) cancelScan();
    else if (latestResult?.job_id) {
        fetch(`${API_BASE}/api/scans/${latestResult.job_id}`, { method: "DELETE" }).catch(() => {});
    }
    if (clearImages) {
        images.forEach(({ url }) => URL.revokeObjectURL(url));
        images.splice(0, images.length);
    }
    stopCamera();
    if (!completedAiJobId) clearScannerModel();
    latestResult = null;
    wireframe = false;
    byId("scanner-wireframe").textContent = "Wireframe mode";
    byId("scanner-results").hidden = true;
    byId("scanner-progress").hidden = true;
    byId("scanner-start").disabled = true;
    renderGallery();
    message("Ready for a new scan. Add clear, overlapping photos of a stationary object.");
}

function downloadMarker() {
    const markerSize = Number(byId("scanner-marker-size").value);
    if (!Number.isFinite(markerSize) || markerSize < 10 || markerSize > 500) {
        message("Enter a valid marker size before downloading the calibration marker.", "error");
        return;
    }
    fetch(`${API_BASE}/api/calibration-marker?size_mm=${markerSize}`)
        .then(async (response) => {
            if (!response.ok) throw new Error(await readError(response));
            const blob = await response.blob();
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = `aruco-marker-0-${markerSize}mm.pdf`;
            link.click();
            URL.revokeObjectURL(url);
            message(`Marker downloaded. Print it at 100% scale with a ${markerSize} mm black square.`, "success");
        })
        .catch((error) => message(`Could not generate marker: ${error.message}. Start the local backend first.`, "error"));
}

function aiMessage(text, kind = "") {
    const element = byId("ai-message");
    element.textContent = text;
    element.className = `ai-message ${kind ? `is-${kind}` : ""}`;
}

function stopAiCamera() {
    aiCameraStream?.getTracks().forEach((track) => track.stop());
    aiCameraStream = null;
    byId("ai-camera-video").srcObject = null;
    byId("ai-camera-box").hidden = true;
    byId("ai-capture").disabled = true;
    byId("ai-torch").hidden = true;
}

function renderAiGallery() {
    const gallery = byId("ai-image-gallery");
    if (!aiPhotos.length) {
        gallery.innerHTML = '<p class="scanner-empty">No images selected. One main view is required.</p>';
        byId("ai-photo-preview").hidden = true;
        byId("ai-photo-empty").hidden = false;
        byId("ai-prepare").disabled = true;
        byId("ai-retake").hidden = true;
        byId("ai-clear-images").hidden = true;
        return;
    }
    byId("ai-photo-preview").src = aiPhotos[0].url;
    byId("ai-photo-preview").hidden = false;
    byId("ai-photo-empty").hidden = true;
    byId("ai-retake").hidden = false;
    byId("ai-clear-images").hidden = false;
    byId("ai-prepare").disabled = Boolean(aiJobId);
    gallery.replaceChildren(...aiPhotos.map((photo, index) => {
        const item = document.createElement("div");
        item.className = "scanner-thumb";
        const image = document.createElement("img");
        image.src = photo.url;
        image.alt = `${index ? `Extra angle ${index}` : "Main view"}`;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "×";
        remove.setAttribute("aria-label", `Remove ${index ? `angle ${index}` : "main image"}`);
        remove.addEventListener("click", () => removeAiPhoto(index));
        const count = document.createElement("span");
        count.textContent = index ? `ANGLE ${index}` : "MAIN VIEW";
        item.append(image, remove, count);
        return item;
    }));
}

function invalidateAiPreparation() {
    if (aiScanId) fetch(`${API_BASE}/api/scan/${aiScanId}`, { method: "DELETE" }).catch(() => {});
    aiScanId = null;
    aiQualityAccepted = false;
    aiCalibration = { calibrated: false };
    byId("ai-cutout-section").hidden = true;
    byId("ai-quality-warning").hidden = true;
    byId("ai-generate").hidden = true;
}

function removeAiPhoto(index) {
    const [photo] = aiPhotos.splice(index, 1);
    if (photo) URL.revokeObjectURL(photo.url);
    invalidateAiPreparation();
    renderAiGallery();
}

function validateAiFile(file) {
    const validMime = ["image/jpeg", "image/png", "image/webp"].includes(file.type);
    if (file.size > 10 * 1024 * 1024) throw new Error(`${file.name} is larger than 10 MB.`);
    if (!validMime && !/\.(jpe?g|png|webp)$/i.test(file.name)) throw new Error(`${file.name} is not JPG, PNG, or WEBP.`);
}

async function checkAiImageQuality(file) {
    const bitmap = await createImageBitmap(file);
    const warnings = [];
    if (Math.min(bitmap.width, bitmap.height) < 512) warnings.push("This photo is below 512 pixels on its short side; use a higher-resolution image if possible.");
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(256, bitmap.width);
    canvas.height = Math.min(256, bitmap.height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
    let luminance = 0;
    let laplacian = 0;
    const gray = new Float32Array(width * height);
    for (let p = 0, i = 0; p < data.length; p += 4, i += 1) {
        gray[i] = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
        luminance += gray[i];
    }
    luminance /= gray.length;
    for (let y = 1; y < height - 1; y += 1) for (let x = 1; x < width - 1; x += 1) {
        const i = y * width + x;
        const value = gray[i - width] + gray[i + width] + gray[i - 1] + gray[i + 1] - 4 * gray[i];
        laplacian += value * value;
    }
    if (luminance < 42) warnings.push("This photo is quite dark. Add even lighting before generating.");
    if (luminance > 225) warnings.push("This photo may be overexposed. Reduce glare if possible.");
    if (laplacian / Math.max(1, (width - 2) * (height - 2)) < 180) warnings.push("This photo may be blurry. Hold still and focus on the object.");
    return warnings;
}

async function addAiPhoto(file, role = "main") {
    if (!file) return false;
    try {
        validateAiFile(file);
        if (aiPhotos.length >= 4) throw new Error("Meshy accepts up to four total views: one main view and three extra angles.");
        const qualityWarnings = await checkAiImageQuality(file);
        if (!aiPhotos.length && role !== "main") role = "main";
        const photo = { file, role, url: URL.createObjectURL(file), qualityWarnings };
        aiPhotos.push(photo);
        invalidateAiPreparation();
        renderAiGallery();
        if (qualityWarnings.length && role === "main") {
            byId("ai-quality-text").textContent = qualityWarnings.join(" ");
            byId("ai-quality-warning").hidden = false;
            byId("ai-quality-use").textContent = "Continue to preprocessing";
            aiQualityAccepted = false;
        } else if (!aiPhotos[0].qualityWarnings.length || aiQualityAccepted) {
            aiMessage("Image added. You can capture or upload up to three additional angles.");
        }
        return true;
    } catch (error) {
        aiMessage(error.message, "error");
        return false;
    }
}

async function openAiCamera() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        aiMessage("Camera access requires HTTPS or localhost in a supported browser. Image upload is still available.", "error");
        return;
    }
    stopAiCamera();
    try {
        aiCameraStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: aiFacingMode }, width: { ideal: 1920 }, height: { ideal: 1080 } },
            audio: false,
        });
        const video = byId("ai-camera-video");
        video.srcObject = aiCameraStream;
        video.classList.toggle("is-mirrored", aiFacingMode === "user");
        byId("ai-camera-box").hidden = false;
        await video.play();
        byId("ai-capture").disabled = false;
        byId("ai-camera-switch").hidden = false;
        const track = aiCameraStream.getVideoTracks()[0];
        const capabilities = track.getCapabilities?.() || {};
        byId("ai-torch").hidden = !capabilities.torch;
        byId("ai-focus-layer").hidden = !(capabilities.focusMode || []).includes("single-shot");
        if (aiPhotos.length >= 1) {
            byId("ai-capture-step").textContent = `Extra angle ${aiPhotos.length} of 3`;
            byId("ai-angle-guidance").textContent = "Keep the object still and move to a new overlapping view; Meshy accepts four views total.";
            byId("ai-capture").textContent = `Capture angle ${aiPhotos.length}`;
            byId("ai-skip-angles").hidden = false;
        } else {
            byId("ai-capture-step").textContent = "Main photo";
            byId("ai-angle-guidance").textContent = "Front view: keep the whole object and a plain background in frame.";
            byId("ai-capture").textContent = "Capture main photo";
            byId("ai-skip-angles").hidden = true;
        }
        aiMessage("Camera ready. Center the entire object, use even light, and avoid reflections.");
    } catch (error) {
        stopAiCamera();
        const text = error.name === "NotAllowedError" || error.name === "SecurityError"
            ? "Camera permission was denied. Allow camera access in browser settings or upload images instead."
            : error.name === "NotFoundError" ? "No camera was found. Connect a camera or upload images instead."
                : error.name === "NotReadableError" ? "The camera is busy in another app. Close that app or upload images instead."
                    : `Could not open the camera (${error.name || "unknown error"}). Upload images instead.`;
        aiMessage(text, "error");
    }
}

async function captureAiObject() {
    const video = byId("ai-camera-video");
    if (!video.videoWidth) return aiMessage("Wait for the live preview before capturing.", "error");
    try {
        const track = aiCameraStream?.getVideoTracks()[0];
        let blob = null;
        if (window.ImageCapture && track) {
            try { blob = await new ImageCapture(track).takePhoto(); } catch { /* canvas fallback */ }
        }
        if (!blob) {
            const canvas = document.createElement("canvas");
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            canvas.getContext("2d").drawImage(video, 0, 0);
            blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
        }
        if (!blob) throw new Error("The camera frame could not be captured. Please try again.");
        const role = aiPhotos.length ? "angle" : "main";
        const succeeded = await addAiPhoto(new File([blob], `vectorflow-${role}-${Date.now()}.jpg`, { type: "image/jpeg" }), role);
        if (succeeded) {
            stopAiCamera();
            aiMessage(aiPhotos.length < 4 ? "Photo added. Reopen camera for another view, or prepare these images." : "Four views captured. Prepare the images for generation.", "success");
        }
    } catch (error) { aiMessage(error.message, "error"); }
}

function setAiProgress(value, stage) {
    const progress = Math.max(0, Math.min(100, Number(value) || 0));
    byId("ai-progress-bar").value = progress;
    byId("ai-progress-value").textContent = `${Math.round(progress)}%`;
    byId("ai-progress-stage").textContent = stage || "Preparing images";
}

function calibrationForm() {
    const method = byId("ai-calibration-method").value;
    const axis = method === "known_dimension" ? byId("ai-calibration-axis").value
        : method === "aruco" ? byId("ai-aruco-axis").value : byId("ai-reference-axis").value;
    const form = new FormData();
    form.set("calibration_method", method);
    form.set("calibration_axis", axis);
    form.set("known_value", byId("ai-known-value").value);
    form.set("known_unit", byId("ai-known-unit").value);
    form.set("marker_size_mm", byId("ai-marker-size").value);
    form.set("reference_edge", byId("ai-reference-edge").value);
    return form;
}

async function prepareAiImages() {
    if (!aiPhotos.length) return aiMessage("Capture or upload a main image first.", "error");
    stopAiCamera();
    byId("ai-prepare").disabled = true;
    byId("ai-generate").hidden = true;
    byId("ai-progress").hidden = false;
    byId("ai-cutout-section").hidden = true;
    setAiProgress(8, "Uploading images to the local backend");
    aiMessage("Images are being normalized and checked locally before you confirm the cut-out preview.");
    try {
        const upload = new FormData();
        aiPhotos.forEach((photo) => upload.append("images", photo.file, photo.file.name));
        let response = await fetch(`${API_BASE}/api/scan/upload`, { method: "POST", body: upload });
        if (!response.ok) throw new Error(await readError(response));
        aiScanId = (await response.json()).scan_id;
        setAiProgress(22, "Removing image backgrounds and checking scale");
        response = await fetch(`${API_BASE}/api/scan/${aiScanId}/preprocess`, { method: "POST", body: calibrationForm() });
        if (!response.ok) throw new Error(await readError(response));
        const result = await response.json();
        aiCalibration = result.calibration || { calibrated: false };
        byId("ai-cutout-gallery").replaceChildren(...result.previews.map((path, index) => {
            const item = document.createElement("div");
            item.className = "ai-cutout-item";
            const image = document.createElement("img");
            image.src = `${API_BASE}${path}`;
            image.alt = `Background removed image ${index + 1}`;
            const caption = document.createElement("span");
            caption.textContent = index ? `Angle ${index}` : "Main view";
            item.append(image, caption);
            return item;
        }));
        byId("ai-cutout-section").hidden = false;
        const warnings = [...(result.warnings || [])];
        const clientWarnings = aiPhotos.flatMap((photo, index) => photo.qualityWarnings.map((warning) => `${index ? `Angle ${index}: ` : "Main view: "}${warning}`));
        const allWarnings = [...new Set([...clientWarnings, ...warnings])];
        byId("ai-quality-warning").hidden = false;
        byId("ai-quality-text").textContent = allWarnings.length
            ? `${allWarnings.join(" ")} Check the cut-out previews. Select Use anyway to continue, or retake the images.`
            : "Review the background-removed images. Select Use anyway to confirm these are the correct object views.";
        byId("ai-quality-use").textContent = "Use these images";
        aiQualityAccepted = false;
        byId("ai-progress").hidden = true;
        byId("ai-prepare").disabled = false;
        aiMessage("Review the locally processed previews and confirm before sending anything to Meshy.");
    } catch (error) {
        byId("ai-progress").hidden = true;
        byId("ai-prepare").disabled = false;
        aiMessage(error instanceof TypeError
            ? `Could not reach the local backend at ${API_BASE}. Start it and install the backend requirements.`
            : error.message, "error");
        if (aiScanId) fetch(`${API_BASE}/api/scan/${aiScanId}`, { method: "DELETE" }).catch(() => {});
        aiScanId = null;
    }
}

async function generateAiModel() {
    if (!aiScanId || !aiQualityAccepted) return aiMessage("Review the previews and confirm them before generation.", "error");
    byId("ai-generate").disabled = true;
    byId("ai-cancel-generation").hidden = false;
    byId("ai-progress").hidden = false;
    byId("ai-results").hidden = true;
    setAiProgress(0, "Sending confirmed images to Meshy securely");
    try {
        const response = await fetch(`${API_BASE}/api/scan/${aiScanId}/generate`, { method: "POST" });
        if (!response.ok) throw new Error(await readError(response));
        const job = await response.json();
        aiJobId = job.job_id;
        await pollAiModel(job.job_id);
    } catch (error) {
        aiJobId = null;
        byId("ai-progress").hidden = true;
        byId("ai-cancel-generation").hidden = true;
        byId("ai-generate").disabled = false;
        aiMessage(error.message, "error");
    }
}

async function pollAiModel(jobId) {
    while (aiJobId === jobId) {
        const response = await fetch(`${API_BASE}/api/scan/jobs/${jobId}`);
        if (!response.ok) throw new Error(await readError(response));
        const job = await response.json();
        setAiProgress(job.progress, job.stage);
        if (["failed", "canceled"].includes(job.status)) throw new Error(job.error || "The AI provider did not complete the model.");
        if (job.status === "succeeded") {
            await loadAiModel(jobId, job.calibration);
            completedAiJobId = jobId;
            aiJobId = null;
            byId("ai-progress").hidden = true;
            byId("ai-cancel-generation").hidden = true;
            byId("ai-generate").disabled = false;
            byId("ai-generate").hidden = true;
            byId("ai-remove-model").hidden = false;
            aiMessage("The actual AI-generated GLB is loaded in the existing Three.js graph. Measurements are estimates.", "success");
            return;
        }
        await new Promise((resolve) => { aiPollTimer = setTimeout(resolve, Math.max(1500, Number(job.retry_after || 4) * 1000)); });
    }
}

async function loadAiModel(jobId, calibration) {
    setAiProgress(98, "Loading and measuring the generated GLB");
    const gltf = await loader.loadAsync(`${API_BASE}/api/scan/jobs/${jobId}/model.glb`);
    gltf.scene.rotation.x = Math.PI / 2;
    if (calibration?.calibrated) applyModelScaleCalibration(gltf.scene, calibration.axis, calibration.known_dimension_m);
    aiMeasurements = measureLoadedModel(gltf.scene);
    aiMeasurements.calibration = calibration || { calibrated: false };
    wireframe = false;
    byId("scanner-results").hidden = true;
    showScannerModel(gltf.scene, { estimated: true, dimensions_m: aiMeasurements.dimensions_m, calibration: aiMeasurements.calibration }, byId("ai-units").value);
    setScannerWireframe(false);
    byId("scanner-wireframe").textContent = "Wireframe mode";
    byId("ai-wireframe").textContent = "Wireframe mode";
    byId("ai-units").value = aiMeasurements.calibration.calibrated ? "cm" : "ru";
    updateScannerUnit(byId("ai-units").value);
    renderAiMeasurements();
    byId("ai-download-model").href = `${API_BASE}/api/scan/jobs/${jobId}/model.glb`;
    byId("ai-results").hidden = false;
    document.querySelector("#stage-shell").scrollIntoView({ behavior: "smooth", block: "center" });
}

function renderAiMeasurements() {
    if (!aiMeasurements) return;
    const calibrated = Boolean(aiMeasurements.calibration?.calibrated);
    const unit = calibrated ? byId("ai-units").value : "ru";
    const factor = unit === "mm" ? 1000 : unit === "cm" ? 100 : unit === "m" ? 1 : 1;
    const suffix = unit === "ru" ? "model units" : unit;
    const volumeFactor = unit === "mm" ? 1e9 : unit === "cm" ? 1e6 : unit === "m" ? 1 : 1;
    const volumeUnit = unit === "ru" ? "model units³" : `${unit}³`;
    const volumeText = aiMeasurements.volume_m3 === null
        ? "Unavailable (open mesh)"
        : `~${(aiMeasurements.volume_m3 * volumeFactor).toPrecision(4)} ${volumeUnit}`;
    const rows = [
        ["EST. LENGTH · X", `~${(aiMeasurements.dimensions_m.length * factor).toPrecision(4)} ${suffix}`],
        ["EST. WIDTH · Y", `~${(aiMeasurements.dimensions_m.width * factor).toPrecision(4)} ${suffix}`],
        ["EST. HEIGHT · Z", `~${(aiMeasurements.dimensions_m.height * factor).toPrecision(4)} ${suffix}`],
        ["EST. VOLUME", volumeText],
    ];
    byId("ai-measurements").replaceChildren(...rows.map(([label, value]) => {
        const card = document.createElement("div");
        card.className = "scanner-measurement";
        const name = document.createElement("span"); name.textContent = label;
        const measurement = document.createElement("b"); measurement.textContent = value;
        card.append(name, measurement); return card;
    }));
    byId("ai-calibration-status").textContent = calibrated ? `CALIBRATED ESTIMATE · ${aiMeasurements.calibration.method.toUpperCase()}` : "UNCALIBRATED · RELATIVE UNITS";
    byId("ai-units").querySelectorAll("option").forEach((option) => { option.disabled = !calibrated && option.value !== "ru"; });
    byId("ai-measurement-note").textContent = `${aiMeasurements.watertight ? "Volume is estimated from the generated closed mesh." : "Volume is unavailable because the generated mesh is open."} Bounding-box dimensions remain AI estimates and are not guaranteed physical measurements.`;
}

async function cancelAiGeneration() {
    if (!aiJobId) return;
    const jobId = aiJobId;
    aiJobId = null;
    clearTimeout(aiPollTimer);
    await fetch(`${API_BASE}/api/scan/jobs/${jobId}`, { method: "DELETE" }).catch(() => {});
    byId("ai-progress").hidden = true;
    byId("ai-cancel-generation").hidden = true;
    byId("ai-generate").disabled = false;
    aiMessage("Generation canceled. You can retry with these confirmed images.");
}

async function removeAiModel() {
    if (aiScanId) fetch(`${API_BASE}/api/scan/${aiScanId}`, { method: "DELETE" }).catch(() => {});
    aiScanId = null;
    completedAiJobId = null;
    aiMeasurements = null;
    clearScannerModel();
    byId("ai-results").hidden = true;
    byId("ai-remove-model").hidden = true;
    byId("ai-generate").hidden = true;
    byId("ai-wireframe").textContent = "Wireframe mode";
    byId("scanner-wireframe").textContent = "Wireframe mode";
    wireframe = false;
    aiMessage("Generated object removed from the 3D graph.");
}

function attachControls() {
    byId("ai-camera-open").addEventListener("click", openAiCamera);
    byId("ai-camera-close").addEventListener("click", () => { stopAiCamera(); aiMessage("Camera closed. Upload an image or reopen the camera when ready."); });
    byId("ai-camera-switch").addEventListener("click", () => {
        aiFacingMode = aiFacingMode === "environment" ? "user" : "environment";
        openAiCamera();
    });
    byId("ai-capture").addEventListener("click", captureAiObject);
    byId("ai-retake").addEventListener("click", () => {
        aiPhotos.forEach((photo) => URL.revokeObjectURL(photo.url));
        aiPhotos.length = 0;
        invalidateAiPreparation();
        renderAiGallery();
        openAiCamera();
    });
    byId("ai-clear-images").addEventListener("click", () => {
        aiPhotos.forEach((photo) => URL.revokeObjectURL(photo.url));
        aiPhotos.length = 0;
        invalidateAiPreparation();
        renderAiGallery();
        aiMessage("Images cleared. Capture or upload a new main photo.");
    });
    byId("ai-upload-open").addEventListener("click", () => byId("ai-image-input").click());
    byId("ai-image-input").addEventListener("change", (event) => {
        const files = [...(event.target.files || [])];
        (async () => {
            for (const file of files) {
                if (aiPhotos.length >= 4) {
                    aiMessage("Meshy accepts a maximum of four views per model. Extra selected files were skipped.", "error");
                    break;
                }
                await addAiPhoto(file, aiPhotos.length ? "angle" : "main");
            }
        })();
        event.target.value = "";
    });
    byId("ai-skip-angles").addEventListener("click", () => { stopAiCamera(); aiMessage("Extra angles skipped. Prepare the captured image set when ready."); });
    byId("ai-torch").addEventListener("click", async () => {
        const track = aiCameraStream?.getVideoTracks()[0];
        if (!track) return;
        try {
            aiTorchEnabled = !aiTorchEnabled;
            await track.applyConstraints({ advanced: [{ torch: aiTorchEnabled }] });
            byId("ai-torch").textContent = aiTorchEnabled ? "Turn torch off" : "Turn torch on";
        } catch { aiMessage("This camera could not change its torch setting.", "error"); }
    });
    byId("ai-focus-layer").addEventListener("click", async (event) => {
        const track = aiCameraStream?.getVideoTracks()[0];
        const rect = event.currentTarget.getBoundingClientRect();
        const x = (event.clientX - rect.left) / rect.width;
        const y = (event.clientY - rect.top) / rect.height;
        try {
            await track?.applyConstraints({ advanced: [{ focusMode: "single-shot", pointsOfInterest: [{ x, y }] }] });
            byId("ai-focus-indicator").hidden = false;
            byId("ai-focus-indicator").style.left = `${x * 100}%`;
            byId("ai-focus-indicator").style.top = `${y * 100}%`;
            setTimeout(() => { byId("ai-focus-indicator").hidden = true; }, 800);
        } catch { aiMessage("Tap-to-focus is not supported by this camera."); }
    });
    byId("ai-quality-use").addEventListener("click", () => {
        if (!aiScanId) {
            byId("ai-quality-warning").hidden = true;
            aiMessage("Quality warning accepted. Continue with background removal and preview.");
            return;
        }
        aiQualityAccepted = true;
        byId("ai-quality-warning").hidden = true;
        byId("ai-generate").hidden = false;
        byId("ai-generate").disabled = false;
        aiMessage("Images confirmed. Generate sends them to Meshy for actual 3D reconstruction.");
    });
    byId("ai-quality-retake").addEventListener("click", () => {
        aiPhotos.forEach((photo) => URL.revokeObjectURL(photo.url));
        aiPhotos.length = 0;
        invalidateAiPreparation();
        renderAiGallery();
        openAiCamera();
    });
    byId("ai-prepare").addEventListener("click", prepareAiImages);
    byId("ai-generate").addEventListener("click", generateAiModel);
    byId("ai-cancel-generation").addEventListener("click", cancelAiGeneration);
    byId("ai-remove-model").addEventListener("click", removeAiModel);
    byId("ai-remove-model-result").addEventListener("click", removeAiModel);
    byId("ai-calibration-method").addEventListener("change", () => {
        const method = byId("ai-calibration-method").value;
        byId("ai-known-calibration").hidden = method !== "known_dimension";
        byId("ai-reference-calibration").hidden = !["card", "a4"].includes(method);
        byId("ai-aruco-calibration").hidden = method !== "aruco";
        invalidateAiPreparation();
    });
    byId("ai-marker-download").addEventListener("click", async (event) => {
        event.preventDefault();
        try {
            const size = Number(byId("ai-marker-size").value);
            const response = await fetch(`${API_BASE}/api/calibration-marker?size_mm=${size}`);
            if (!response.ok) throw new Error(await readError(response));
            const url = URL.createObjectURL(await response.blob());
            const link = document.createElement("a"); link.href = url; link.download = `aruco-marker-0-${size}mm.pdf`; link.click(); URL.revokeObjectURL(url);
        } catch (error) { aiMessage(`Could not create the marker. ${error.message}`, "error"); }
    });
    byId("ai-units").addEventListener("change", () => {
        if (!aiMeasurements) return;
        updateScannerUnit(byId("ai-units").value);
        renderAiMeasurements();
    });
    byId("ai-wireframe").addEventListener("click", (event) => {
        wireframe = !wireframe;
        setScannerWireframe(wireframe);
        event.currentTarget.textContent = wireframe ? "Solid mode" : "Wireframe mode";
        byId("scanner-wireframe").textContent = event.currentTarget.textContent;
    });
    byId("ai-reset-view").addEventListener("click", () => byId("reset-camera").click());
    window.addEventListener("pagehide", () => {
        stopAiCamera();
        aiPhotos.forEach((photo) => URL.revokeObjectURL(photo.url));
        if (aiScanId) fetch(`${API_BASE}/api/scan/${aiScanId}`, { method: "DELETE", keepalive: true }).catch(() => {});
    });

    byId("scanner-upload-open").addEventListener("click", () => byId("scanner-file-input").click());
    byId("scanner-file-input").addEventListener("change", (event) => {
        for (const file of event.target.files || []) addImage(file);
        event.target.value = "";
        renderGallery();
    });
    byId("scanner-new").addEventListener("click", () => resetScanner(true));
    byId("scanner-view-reset").addEventListener("click", () => byId("reset-camera").click());
    byId("scanner-view-fullscreen").addEventListener("click", () => byId("fullscreen").click());
    byId("scanner-clear-images").addEventListener("click", () => resetScanner(true));
    byId("scanner-another").addEventListener("click", () => resetScanner(true));
    byId("scanner-camera-open").addEventListener("click", openCamera);
    byId("scanner-camera-close").addEventListener("click", () => { stopCamera(); message("Camera closed. Captured images are kept in this scan."); });
    byId("scanner-camera-switch").addEventListener("click", () => {
        cameraFacing = cameraFacing === "environment" ? "user" : "environment";
        openCamera();
    });
    byId("scanner-capture").addEventListener("click", capturePhoto);
    byId("scanner-guide-prev").addEventListener("click", () => { guideIndex = (guideIndex - 1 + captureViews.length) % captureViews.length; renderGuidance(); });
    byId("scanner-guide-next").addEventListener("click", () => { guideIndex = (guideIndex + 1) % captureViews.length; renderGuidance(); });
    byId("scanner-start").addEventListener("click", startReconstruction);
    byId("scanner-cancel").addEventListener("click", cancelScan);
    byId("scanner-marker-download").addEventListener("click", downloadMarker);
    byId("scanner-units").addEventListener("change", () => {
        if (latestResult) {
            updateScannerUnit(byId("scanner-units").value);
            renderResults(latestResult, latestResult.job_id);
        }
    });
    byId("scanner-wireframe").addEventListener("click", (event) => {
        wireframe = !wireframe;
        setScannerWireframe(wireframe);
        event.currentTarget.textContent = wireframe ? "Solid mode" : "Wireframe mode";
        byId("ai-wireframe").textContent = event.currentTarget.textContent;
        byId("scanner-results").hidden = true;
        byId("ai-results").hidden = true;
    });
    window.addEventListener("pagehide", stopCamera);
    window.addEventListener("pagehide", stopAiCamera);
    document.addEventListener("visibilitychange", () => {
        if (document.hidden && cameraStream) {
            stopCamera();
            message("Camera stopped because this tab is no longer visible.");
        }
        if (document.hidden && aiCameraStream) {
            stopAiCamera();
            aiMessage("Camera stopped because this tab is no longer visible.");
        }
    });
}

attachControls();
renderGuidance();
renderGallery();
