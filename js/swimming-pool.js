const select = (selector) => document.querySelector(selector);

const dimensionDefinitions = [
    { key: "length", label: "Length", min: 1, max: 50, initial: 10 },
    { key: "width", label: "Width", min: 1, max: 30, initial: 5 },
    { key: "depth", label: "Depth", min: 0.5, max: 10, initial: 2 },
];

const presets = {
    small: [6, 3, 1.5],
    standard: [10, 5, 2],
    large: [20, 10, 3],
    olympic: [50, 25, 2.5],
};

const poolSpecifications = {
    small: {
        title: "Residential Static",
        rows: [
            ["Length", "6 m", "Residential preset dimension"],
            ["Width", "3 m", "Residential preset dimension"],
            ["Depth", "1.5 m", "Residential preset dimension"],
        ],
    },
    olympic: {
        title: "Olympic Pool",
        rows: [
            ["Length", "50 m (164 ft)", "Standard long-course distance"],
            ["Width", "25 m (82 ft)", "Accommodates ten 2.5 m lanes"],
            ["Depth", "2 m minimum; 2.5–3 m recommended", "Deeper water reduces wave turbulence; diving pools are deeper (3–5 m)"],
            ["Lanes", "10 lanes (2.5 m each)", "Usually 8 racing lanes with outer buffer lanes"],
        ],
    },
};

const dimensions = Object.fromEntries(
    dimensionDefinitions.map(({ key, initial }) => [key, initial]),
);

const demoSteps = [
    { dimensions: [10, 5, 2], note: "Start with the standard pool: 10 x 5 x 2 = 100 m^3." },
    { dimensions: [15, 5, 2], note: "Increase length to 15 m. Volume rises to 150 m^3." },
    { dimensions: [15, 8, 2], note: "Increase width to 8 m. Volume rises to 240 m^3." },
    { dimensions: [15, 8, 3], note: "Increase depth to 3 m. Volume reaches 360 m^3." },
    { dimensions: [15, 8, 3], note: "15 x 8 x 3 = 360 m^3: an increase of 260 m^3 (260%)." },
];

let savedDimensions = null;
let demoIndex = 0;
let renderer;
let scene;
let camera;
let poolGroup;
let annotationGroup;
let radius = 25;
let azimuth = -0.72;
let polar = 1.05;
let target = new THREE.Vector3(0, 0, -1);
let activePointer = null;
let isPanning = false;
let previousPointer = { x: 0, y: 0 };
let imageReference = null;
let imageTexture = null;
let imageAspect = 1;
let cameraStream = null;
let cameraFacingMode = "environment";

function formatNumber(value) {
    return Number(value.toFixed(2)).toString();
}

function calculatePoolVolume() {
    return dimensions.length * dimensions.width * dimensions.depth;
}

function createDimensionControls() {
    const container = select("#pool-dimensions");

    container.innerHTML = dimensionDefinitions
        .map(({ key, label, min, max, initial }) => `
            <div class="pool-dimension">
                <div class="pool-dimension-head">
                    <label for="${key}-number">${label}</label>
                    <div>
                        <input
                            id="${key}-number"
                            type="number"
                            min="${min}"
                            max="${max}"
                            step="0.1"
                            value="${initial}"
                            aria-label="${label} in metres"
                        >
                        <span class="pool-unit">m</span>
                    </div>
                </div>
                <input
                    id="${key}-range"
                    type="range"
                    min="${min}"
                    max="${max}"
                    step="0.1"
                    value="${initial}"
                    aria-label="${label} slider"
                >
            </div>
        `)
        .join("");
}

function disposeGroup(group) {
    for (const object of [...group.children]) {
        group.remove(object);
        object.geometry?.dispose();

        if (Array.isArray(object.material)) {
            object.material.forEach((material) => {
                material.map?.dispose();
                material.dispose();
            });
        } else if (object.material) {
            object.material.map?.dispose();
            object.material.dispose();
        }
    }
}

function createLabel(text, position) {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 80;

    const context = canvas.getContext("2d");
    context.fillStyle = "#061220d9";
    context.beginPath();
    context.roundRect(8, 8, 304, 64, 12);
    context.fill();
    context.font = "bold 36px sans-serif";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillStyle = "#b8f4f0";
    context.fillText(text, 160, 40);

    const texture = new THREE.CanvasTexture(canvas);
    const sprite = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: texture,
            transparent: true,
            depthTest: false,
        }),
    );
    sprite.scale.set(3.4, 0.85, 1);
    sprite.position.copy(position);
    annotationGroup.add(sprite);
}

function createDimensionLine(start, end) {
    const geometry = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(...start),
        new THREE.Vector3(...end),
    ]);
    const material = new THREE.LineBasicMaterial({ color: 0x9be5ec });
    annotationGroup.add(new THREE.Line(geometry, material));
}

function positionCamera(resetTarget = false) {
    const largestDimension = Math.max(
        dimensions.length,
        dimensions.width,
        dimensions.depth,
        2,
    );

    radius = largestDimension * 2.05;
    target.z = -dimensions.depth / 2;

    if (resetTarget) {
        target.set(0, 0, -dimensions.depth / 2);
    }

    camera.near = 0.1;
    camera.far = radius * 10;
    camera.updateProjectionMatrix();
    orientCamera();
}

function orientCamera() {
    camera.position.set(
        target.x + radius * Math.sin(polar) * Math.cos(azimuth),
        target.y + radius * Math.sin(polar) * Math.sin(azimuth),
        target.z + radius * Math.cos(polar),
    );
    camera.up.set(0, 0, 1);
    camera.lookAt(target);
}

function createPoolGeometry() {
    disposeGroup(poolGroup);
    disposeGroup(annotationGroup);

    const { length, width, depth } = dimensions;
    const wallThickness = 0.14;
    const floorZ = -depth;
    const makeMaterial = (color, opacity = 1) =>
        new THREE.MeshStandardMaterial({
            color,
            roughness: 0.42,
            metalness: 0.04,
            transparent: opacity < 1,
            opacity,
            side: THREE.DoubleSide,
            depthWrite: opacity >= 1,
        });

    const floor = new THREE.Mesh(
        new THREE.BoxGeometry(length, width, wallThickness),
        makeMaterial(0x8ac4d0),
    );
    floor.position.set(0, 0, floorZ - wallThickness / 2);
    poolGroup.add(floor);

    const wallGeometry = [
        { size: [length, wallThickness, depth], position: [0, -width / 2, -depth / 2] },
        { size: [length, wallThickness, depth], position: [0, width / 2, -depth / 2] },
        { size: [wallThickness, width, depth], position: [-length / 2, 0, -depth / 2] },
        { size: [wallThickness, width, depth], position: [length / 2, 0, -depth / 2] },
    ];

    for (const wall of wallGeometry) {
        const mesh = new THREE.Mesh(
            new THREE.BoxGeometry(...wall.size),
            makeMaterial(0x5599bd, 0.86),
        );
        mesh.position.set(...wall.position);
        poolGroup.add(mesh);
    }

    const water = new THREE.Mesh(
        new THREE.PlaneGeometry(length - wallThickness * 2, width - wallThickness * 2),
        makeMaterial(0x168db5, 0.37),
    );
    water.position.z = -0.12;
    poolGroup.add(water);

    const outline = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(length, width, 0.01)),
        new THREE.LineBasicMaterial({ color: 0x88e4e8 }),
    );
    poolGroup.add(outline);

    const gridSize = Math.ceil((Math.max(length, width) * 1.8) / 5) * 5;
    const grid = new THREE.GridHelper(gridSize, gridSize, 0x435779, 0x24334c);
    grid.rotation.x = Math.PI / 2;
    grid.position.z = -depth - wallThickness - 0.12;
    poolGroup.add(grid);

    const axes = new THREE.AxesHelper(Math.max(length, width, depth) * 0.72);
    axes.position.set(-length / 2, -width / 2, floorZ - 0.2);
    poolGroup.add(axes);

    addDimensionAnnotations(length, width, depth, wallThickness);
    addIntegrationSlices(length, width, depth);
    positionCamera();
}

function addDimensionAnnotations(length, width, depth, wallThickness) {
    const widthOffset = width / 2 + wallThickness + 1;
    const lengthOffset = length / 2 + wallThickness + 1;

    createDimensionLine([-length / 2, -widthOffset, 0], [length / 2, -widthOffset, 0]);
    createDimensionLine([-lengthOffset, -width / 2, 0], [-lengthOffset, width / 2, 0]);
    createDimensionLine([lengthOffset, width / 2, -depth], [lengthOffset, width / 2, 0]);

    createLabel(`L = ${formatNumber(length)} m`, new THREE.Vector3(0, -widthOffset - 0.6, 0.15));
    createLabel(`W = ${formatNumber(width)} m`, new THREE.Vector3(-lengthOffset - 0.7, 0, 0.15));
    createLabel(`D = ${formatNumber(depth)} m`, new THREE.Vector3(lengthOffset + 0.7, width / 2, -depth / 2));
}

function addIntegrationSlices(length, width, depth) {
    if (!select("#pool-slices-toggle").checked) {
        return;
    }

    const axis = select("#pool-slice-axis").value;
    const count = Number(select("#pool-slice-count").value);

    for (let index = 0; index < count; index += 1) {
        const sliceSize =
            axis === "x"
                ? [length / count * 0.8, width, depth]
                : axis === "y"
                  ? [length, width / count * 0.8, depth]
                  : [length, width, depth / count * 0.8];

        const slice = new THREE.Mesh(
            new THREE.BoxGeometry(...sliceSize),
            new THREE.MeshBasicMaterial({
                color: 0x35d4d4,
                wireframe: true,
                transparent: true,
                opacity: 0.48,
            }),
        );

        if (axis === "x") {
            slice.position.x = -length / 2 + (index + 0.5) * length / count;
        } else if (axis === "y") {
            slice.position.y = -width / 2 + (index + 0.5) * width / count;
        } else {
            slice.position.z = -depth + (index + 0.5) * depth / count;
        }

        poolGroup.add(slice);
    }
}

function updateMathematics() {
    const { length, width, depth } = dimensions;
    const volume = calculatePoolVolume();
    const area = length * width;

    select("#pool-stat-length").textContent = `${formatNumber(length)} m`;
    select("#pool-stat-width").textContent = `${formatNumber(width)} m`;
    select("#pool-stat-depth").textContent = `${formatNumber(depth)} m`;
    select("#pool-stat-volume").textContent = `${formatNumber(volume)} m\u00b3`;
    select("#pool-stat-litres").textContent = `${(volume * 1000).toLocaleString()} L`;
    select("#pool-stat-area").textContent = `${formatNumber(area)} m\u00b2`;
    select("#pool-stage-volume").textContent = `${formatNumber(volume)} m\u00b3`;

    // Each evaluated bound comes directly from the current dimensions.
    select("#pool-equation").innerHTML = `
        <div>V = \u222b<sub>0</sub><sup>${formatNumber(length)}</sup> \u222b<sub>0</sub><sup>${formatNumber(width)}</sup> \u222b<sub>0</sub><sup>${formatNumber(depth)}</sup> 1 dz dy dx</div>
        <div>Integrate z: \u222b<sub>0</sub><sup>${formatNumber(length)}</sup> \u222b<sub>0</sub><sup>${formatNumber(width)}</sup> [z]<sub>0</sub><sup>${formatNumber(depth)}</sup> dy dx</div>
        <div>Evaluate z: \u222b<sub>0</sub><sup>${formatNumber(length)}</sup> \u222b<sub>0</sub><sup>${formatNumber(width)}</sup> ${formatNumber(depth)} dy dx</div>
        <div>Integrate y: \u222b<sub>0</sub><sup>${formatNumber(length)}</sup> [${formatNumber(depth)}y]<sub>0</sub><sup>${formatNumber(width)}</sup> dx</div>
        <div>Evaluate y: \u222b<sub>0</sub><sup>${formatNumber(length)}</sup> ${formatNumber(depth * width)} dx</div>
        <div>Integrate x: [${formatNumber(depth * width)}x]<sub>0</sub><sup>${formatNumber(length)}</sup></div>
        <div class="pool-final">V = L \u00d7 W \u00d7 D = ${formatNumber(length)} \u00d7 ${formatNumber(width)} \u00d7 ${formatNumber(depth)} = ${formatNumber(volume)} m\u00b3</div>
    `;
}

function updateComparison() {
    const result = select("#pool-compare-result");

    if (!savedDimensions) {
        result.textContent = "Save dimensions to compare.";
        return;
    }

    const originalVolume =
        savedDimensions.length * savedDimensions.width * savedDimensions.depth;
    const currentVolume = calculatePoolVolume();
    const difference = currentVolume - originalVolume;
    const percentage = originalVolume ? (difference / originalVolume) * 100 : 0;

    result.innerHTML = `
        Original: ${formatNumber(originalVolume)} m\u00b3<br>
        Modified: ${formatNumber(currentVolume)} m\u00b3<br>
        Difference: ${formatNumber(difference)} m\u00b3 \u00b7 ${formatNumber(percentage)}% change
    `;
}

function updateDimensionFields() {
    for (const { key } of dimensionDefinitions) {
        select(`#${key}-number`).value = dimensions[key];
        select(`#${key}-range`).value = dimensions[key];
    }
}

function updatePoolSpecifications(preset) {
    const panel = select("#pool-specifications");
    const specification = poolSpecifications[preset];

    if (!specification) {
        panel.hidden = true;
        return;
    }

    panel.hidden = false;
    panel.querySelector("h4").textContent = specification.title;
    panel.querySelector("tbody").innerHTML = specification.rows
        .map(([name, measurement, notes]) => `
            <tr><th scope="row">${name}</th><td>${measurement}</td><td>${notes}</td></tr>
        `)
        .join("");
}

function updateSimulator() {
    updateDimensionFields();
    updateMathematics();
    createPoolGeometry();
    updateImageReferencePosition();
    updateComparison();
}

function updateImageReferencePosition() {
    if (!imageReference) return;
    imageReference.position.set(
        Number(select("#pool-image-x").value),
        -dimensions.width / 2 - 0.8,
        Number(select("#pool-image-z").value),
    );
}

function updateImageReferenceTransform() {
    if (!imageReference) return;
    const scale = Number(select("#pool-image-scale").value);
    const height = 2.4 * scale;
    imageReference.scale.set(height * imageAspect, height, 1);
    imageReference.rotation.set(Math.PI / 2, 0, THREE.MathUtils.degToRad(Number(select("#pool-image-rotation").value)));
    updateImageReferencePosition();
}

function disposeImageReference() {
    if (!imageReference) return;
    scene.remove(imageReference);
    imageReference.geometry.dispose();
    imageReference.material.dispose();
    imageTexture?.dispose();
    imageReference = null;
    imageTexture = null;
}

function setImageControlsEnabled(enabled) {
    ["#pool-image-visible", "#pool-image-remove", "#pool-image-x", "#pool-image-z", "#pool-image-rotation", "#pool-image-scale", "#pool-image-reset"]
        .forEach((selector) => { select(selector).disabled = !enabled; });
}

function downsampleImage(image, maxDimension = 2048) {
    const sourceWidth = image.width || image.videoWidth;
    const sourceHeight = image.height || image.videoHeight;
    const factor = Math.min(1, maxDimension / Math.max(sourceWidth, sourceHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(sourceWidth * factor));
    canvas.height = Math.max(1, Math.round(sourceHeight * factor));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
}

async function decodeImageFile(file) {
    if (window.createImageBitmap) return createImageBitmap(file);
    const objectUrl = URL.createObjectURL(file);
    try {
        return await new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = () => reject(new Error("Image decoding failed"));
            image.src = objectUrl;
        });
    } finally {
        URL.revokeObjectURL(objectUrl);
    }
}

async function setReferenceImage(image) {
    const canvas = downsampleImage(image);
    const nextTexture = new THREE.CanvasTexture(canvas);
    nextTexture.colorSpace = THREE.SRGBColorSpace;
    nextTexture.anisotropy = renderer.capabilities.getMaxAnisotropy();
    const nextAspect = canvas.width / canvas.height;
    const nextMesh = new THREE.Mesh(
        new THREE.PlaneGeometry(1, 1),
        new THREE.MeshBasicMaterial({ map: nextTexture, side: THREE.DoubleSide, transparent: true }),
    );
    nextMesh.renderOrder = 2;
    disposeImageReference();
    imageTexture = nextTexture;
    imageAspect = nextAspect;
    imageReference = nextMesh;
    scene.add(imageReference);
    imageReference.visible = select("#pool-image-visible").checked;
    const preview = select("#pool-image-preview");
    preview.src = canvas.toDataURL("image/jpeg", 0.82);
    preview.hidden = false;
    select("#pool-image-visible").checked = true;
    setImageControlsEnabled(true);
    select("#pool-image-x").value = 0;
    select("#pool-image-z").value = 1;
    select("#pool-image-rotation").value = 0;
    select("#pool-image-scale").value = 1;
    updateImageReferenceTransform();
    select("#pool-image-message").textContent = "Image ready in the 3D pool scene. Your image remains on this device.";
}

function stopCamera() {
    cameraStream?.getTracks().forEach((track) => track.stop());
    cameraStream = null;
    const video = select("#pool-camera-video");
    video.srcObject = null;
    select("#pool-camera-panel").hidden = true;
}

async function openCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
        select("#pool-image-message").textContent = "Camera access is unavailable here. Use Upload image instead.";
        return;
    }
    stopCamera();
    try {
        cameraStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: cameraFacingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
        });
        const video = select("#pool-camera-video");
        video.srcObject = cameraStream;
        select("#pool-camera-panel").hidden = false;
        await video.play();
        select("#pool-image-message").textContent = "Camera is ready. Capture a photo or close the camera.";
    } catch (error) {
        stopCamera();
        const reason = error.name === "NotAllowedError" || error.name === "SecurityError"
            ? "Camera permission was denied. You can still upload an image."
            : "Camera is unavailable. Check that it is connected and not being used by another app, or upload an image.";
        select("#pool-image-message").textContent = reason;
    }
}

function attachImageReferenceControls() {
    select("#pool-image-upload").addEventListener("click", () => select("#pool-image-file").click());
    select("#pool-image-file").addEventListener("change", async (event) => {
        const file = event.target.files?.[0];
        if (!file) return;
        const supportedType = /^image\/(jpeg|png|webp)$/.test(file.type);
        const supportedExtension = /\.(jpe?g|png|webp)$/i.test(file.name);
        if (!supportedType && !supportedExtension) {
            select("#pool-image-message").textContent = "Choose a JPG, PNG, or WEBP image.";
            event.target.value = "";
            return;
        }
        let bitmap;
        try {
            bitmap = await decodeImageFile(file);
            await setReferenceImage(bitmap);
        } catch {
            select("#pool-image-message").textContent = "This image could not be opened. Try a different JPG, PNG, or WEBP file.";
        } finally {
            bitmap?.close();
        }
        event.target.value = "";
    });
    select("#pool-camera-open").addEventListener("click", openCamera);
    select("#pool-camera-switch").addEventListener("click", () => {
        cameraFacingMode = cameraFacingMode === "environment" ? "user" : "environment";
        openCamera();
    });
    select("#pool-camera-close").addEventListener("click", () => {
        stopCamera();
        select("#pool-image-message").textContent = "Camera closed. Upload remains available.";
    });
    select("#pool-camera-capture").addEventListener("click", async () => {
        const video = select("#pool-camera-video");
        if (!video.videoWidth) return;
        try {
            await setReferenceImage(video);
            stopCamera();
        } catch {
            select("#pool-image-message").textContent = "The photo could not be processed. Please try again or upload an image.";
        }
    });
    select("#pool-image-remove").addEventListener("click", () => {
        disposeImageReference();
        select("#pool-image-preview").removeAttribute("src");
        select("#pool-image-preview").hidden = true;
        setImageControlsEnabled(false);
        select("#pool-image-message").textContent = "Image removed. Upload or capture a new reference whenever you are ready.";
    });
    select("#pool-image-visible").addEventListener("change", (event) => {
        if (imageReference) imageReference.visible = event.target.checked;
    });
    ["#pool-image-x", "#pool-image-z", "#pool-image-rotation", "#pool-image-scale"].forEach((selector) => {
        select(selector).addEventListener("input", updateImageReferenceTransform);
    });
    select("#pool-image-reset").addEventListener("click", () => {
        select("#pool-image-x").value = 0;
        select("#pool-image-z").value = 1;
        select("#pool-image-rotation").value = 0;
        select("#pool-image-scale").value = 1;
        select("#pool-image-visible").checked = true;
        if (imageReference) imageReference.visible = true;
        updateImageReferenceTransform();
    });
    window.addEventListener("pagehide", stopCamera);
}

function createScene() {
    const canvasContainer = select("#pool-canvas");

    scene = new THREE.Scene();
    scene.background = new THREE.Color("#080e20");
    camera = new THREE.PerspectiveCamera(43, 1, 0.1, 2000);
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    canvasContainer.appendChild(renderer.domElement);

    poolGroup = new THREE.Group();
    annotationGroup = new THREE.Group();
    scene.add(poolGroup, annotationGroup);
    scene.add(new THREE.HemisphereLight(0xd9efff, 0x192943, 2));

    const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
    keyLight.position.set(10, -12, 22);
    keyLight.castShadow = true;
    scene.add(keyLight);

    const resizeRenderer = () => {
        const width = Math.max(canvasContainer.clientWidth, 1);
        const height = Math.max(canvasContainer.clientHeight, 1);
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
    };

    new ResizeObserver(resizeRenderer).observe(canvasContainer);
    resizeRenderer();
    attachCameraControls(canvasContainer);
    window.addEventListener("resize", resizeRenderer);
    document.addEventListener("fullscreenchange", resizeRenderer);

    const render = () => {
        requestAnimationFrame(render);
        renderer.render(scene, camera);
    };
    render();
}

function attachCameraControls(canvasContainer) {
    const canvas = renderer.domElement;

    canvas.addEventListener("pointerdown", (event) => {
        activePointer = event.pointerId;
        isPanning = event.button === 2 || event.shiftKey;
        previousPointer = { x: event.clientX, y: event.clientY };
        canvas.setPointerCapture(event.pointerId);
    });

    canvas.addEventListener("pointermove", (event) => {
        if (activePointer === null) {
            return;
        }

        const deltaX = event.clientX - previousPointer.x;
        const deltaY = event.clientY - previousPointer.y;
        previousPointer = { x: event.clientX, y: event.clientY };

        if (isPanning) {
            const scale = radius / Math.max(canvasContainer.clientHeight, 1);
            target.x -= deltaX * scale;
            target.y += deltaY * scale;
        } else {
            azimuth -= deltaX * 0.006;
            polar = Math.max(0.08, Math.min(Math.PI - 0.08, polar + deltaY * 0.006));
        }

        orientCamera();
    });

    canvas.addEventListener("pointerup", () => {
        activePointer = null;
    });
    canvas.addEventListener("pointercancel", () => {
        activePointer = null;
    });
    canvas.addEventListener("contextmenu", (event) => event.preventDefault());
    canvas.addEventListener(
        "wheel",
        (event) => {
            event.preventDefault();
            radius = Math.max(2, Math.min(1000, radius * Math.exp(event.deltaY * 0.001)));
            orientCamera();
        },
        { passive: false },
    );
}

function attachDimensionControls() {
    for (const { key, min, max } of dimensionDefinitions) {
        const numberInput = select(`#${key}-number`);
        const rangeInput = select(`#${key}-range`);

        const updateDimension = (input) => {
            const parsedValue = Number(input.value);
            if (!Number.isFinite(parsedValue)) {
                return;
            }

            dimensions[key] = Math.round(Math.max(min, Math.min(max, parsedValue)) * 10) / 10;
            updateSimulator();
        };

        numberInput.addEventListener("input", () => {
            if (numberInput.value !== "") {
                updateDimension(numberInput);
            }
        });
        numberInput.addEventListener("change", () => updateDimension(numberInput));
        rangeInput.addEventListener("input", () => updateDimension(rangeInput));
    }
}

function attachPresetControls() {
    document.querySelectorAll("[data-preset]").forEach((button) => {
        button.addEventListener("click", () => {
            [dimensions.length, dimensions.width, dimensions.depth] = presets[button.dataset.preset];
            updatePoolSpecifications(button.dataset.preset);
            updateSimulator();
        });
    });
}

function attachViewControls() {
    document.querySelectorAll("[data-pool-view]").forEach((button) => {
        button.addEventListener("click", () => {
            const view = button.dataset.poolView;
            azimuth = view === "side" ? 0 : view === "iso" ? -0.72 : -Math.PI / 2;
            polar = view === "top" ? 0.06 : view === "iso" ? 1.05 : Math.PI / 2;
            positionCamera();
        });
    });

    select("#pool-reset-camera").addEventListener("click", () => {
        azimuth = -0.72;
        polar = 1.05;
        positionCamera(true);
    });

    select("#pool-fullscreen").addEventListener("click", async () => {
        const stage = select("#pool-stage");
        if (document.fullscreenElement) {
            await document.exitFullscreen();
        } else {
            await stage.requestFullscreen?.();
        }
    });

    select("#pool-present").addEventListener("click", () => {
        document.body.classList.toggle("pool-presentation");
    });
}

function attachSliceControls() {
    select("#pool-slices-toggle").addEventListener("change", updateSimulator);
    select("#pool-slice-axis").addEventListener("change", () => {
        if (select("#pool-slices-toggle").checked) updateSimulator();
    });
    select("#pool-slice-count").addEventListener("input", () => {
        if (select("#pool-slices-toggle").checked) updateSimulator();
    });
}

function attachComparisonControls() {
    select("#pool-save").addEventListener("click", () => {
        savedDimensions = { ...dimensions };
        updateComparison();
    });
    select("#pool-clear-save").addEventListener("click", () => {
        savedDimensions = null;
        updateComparison();
    });
}

function showDemoStep() {
    const step = demoSteps[demoIndex];
    [dimensions.length, dimensions.width, dimensions.depth] = step.dimensions;
    updateSimulator();

    select("#pool-demo-step").textContent = `Step ${demoIndex + 1} of ${demoSteps.length}`;
    select("#pool-demo-note").textContent = step.note;
    select("#pool-demo-prev").disabled = demoIndex === 0;
    select("#pool-demo-next").disabled = demoIndex === demoSteps.length - 1;
}

function attachDemoControls() {
    select("#pool-demo-start").addEventListener("click", () => {
        select("#pool-demo-controls").hidden = false;
        select("#pool-demo-start").hidden = true;
        demoIndex = 0;
        showDemoStep();
    });
    select("#pool-demo-next").addEventListener("click", () => {
        if (demoIndex < demoSteps.length - 1) {
            demoIndex += 1;
            showDemoStep();
        }
    });
    select("#pool-demo-prev").addEventListener("click", () => {
        if (demoIndex > 0) {
            demoIndex -= 1;
            showDemoStep();
        }
    });
    select("#pool-demo-restart").addEventListener("click", () => {
        demoIndex = 0;
        showDemoStep();
    });
    select("#pool-demo-exit").addEventListener("click", () => {
        select("#pool-demo-controls").hidden = true;
        select("#pool-demo-start").hidden = false;
        select("#pool-demo-note").textContent = "";
    });
}

function initializeSwimmingPoolSimulator() {
    createDimensionControls();
    createScene();
    attachDimensionControls();
    attachPresetControls();
    attachViewControls();
    attachSliceControls();
    attachComparisonControls();
    attachDemoControls();
    attachImageReferenceControls();
    updateSimulator();
}

initializeSwimmingPoolSimulator();
