const video = document.getElementById("webcamVideo");
const sourceCanvas = document.getElementById("sourceCanvas");
const outputCanvas = document.getElementById("outputCanvas");
const compareCanvas = document.getElementById("compareCanvas");
const viewfinder = document.getElementById("viewfinder");
const startButton = document.getElementById("startButton");
const snapshotButton = document.getElementById("snapshotButton");
const mirrorToggle = document.getElementById("mirrorToggle");
const compareToggle = document.getElementById("compareToggle");
const intensitySlider = document.getElementById("intensitySlider");
const intensityValue = document.getElementById("intensityValue");
const statusText = document.getElementById("statusText");
const fpsReadout = document.getElementById("fpsReadout");
const filterButtons = Array.from(document.querySelectorAll("[data-filter]"));

// Matches the CSS mobile-app-shell breakpoint (style.css). Below this width
// the viewfinder is full-bleed and cover-crops whatever the camera provides,
// so script.js must not fight that with an inline aspect-ratio override.
const mobileLayoutQuery = window.matchMedia("(max-width: 640px)");

const FILTERS = {
    original: "Original",
    grayscale: "Grayscale",
    sepia: "Sepia",
    duotone: "Duotone",
    thermal: "Thermal",
    blur: "Blur",
    sharpen: "Sharpen",
    pencilSketch: "Pencil Sketch",
    cartoonify: "Cartoonify",
    ascii: "ASCII Render",
    neonEdges: "Neon Edges",
    pixelate: "Pixelate",
    lightTrail: "Light Trail",
    vhsGlitch: "VHS Glitch",
};

// ASCII Render is the one filter that skips the OpenCV Mat pipeline
// entirely and draws text glyphs straight onto the output canvas.
const ASCII_RAMP = " .:-=+*#%@"; // sparsest (darkest) to densest (brightest)
const ASCII_MIN_CELL = 10; // px, at full intensity (finest detail)
const ASCII_MAX_CELL = 22; // px, at zero intensity (coarsest, fastest)
const ASCII_CHAR_ASPECT = 0.62; // typical monospace glyph width/height ratio
const ASCII_FONT_FAMILY =
    'ui-monospace, "SFMono-Regular", "JetBrains Mono", Consolas, "Liberation Mono", monospace';

// Explicit sepia color transform matrix.
// Each output channel is a weighted mix of the input RGB channels.
const SEPIA_MATRIX_VALUES = [
    0.393, 0.769, 0.189,
    0.349, 0.686, 0.168,
    0.272, 0.534, 0.131,
];

// Explicit 3x3 sharpening kernel. Center pixel emphasized, neighbors subtracted.
const SHARPEN_KERNEL_VALUES = [
    0, -1, 0,
    -1, 5, -1,
    0, -1, 0,
];

const DUOTONE_SHADOW = [18, 20, 38]; // deep navy, R,G,B
const DUOTONE_HIGHLIGHT = [255, 90, 190]; // magenta

const state = {
    stream: null,
    animationFrameId: null,
    activeFilter: "original",
    openCvReady: false,
    intensity: 50,
    mirrored: false,
    comparing: false,
    kernels: {
        sepia: null,
        sharpen: null,
        duotoneLut: null,
        thermalLut: null,
    },
    fps: {
        lastTimestamp: 0,
        frameCount: 0,
        lastUpdate: 0,
    },
    loggedFilterError: false,
    trailAccumulator: null,
    asciiSampleCanvas: null,
};

function setStatus(message) {
    statusText.textContent = message;
}

function setControlsEnabled(enabled) {
    snapshotButton.disabled = !enabled;
}

function syncFilterButtons() {
    filterButtons.forEach((button) => {
        const isActive = button.dataset.filter === state.activeFilter;
        button.classList.toggle("active", isActive);
        button.setAttribute("aria-pressed", String(isActive));
    });
}

function setActiveFilter(filterName) {
    state.activeFilter = filterName;
    syncFilterButtons();
    viewfinder.classList.toggle("vhs-active", filterName === "vhsGlitch");
    setStatus(`Filter selected: ${FILTERS[filterName]}.`);
}

function ensureCanvasesMatchVideo() {
    const width = video.videoWidth || 640;
    const height = video.videoHeight || 480;

    [sourceCanvas, outputCanvas, compareCanvas].forEach((canvas) => {
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
        }
    });

    if (mobileLayoutQuery.matches) {
        // Mobile app shell: the viewfinder fills the available screen space
        // and object-fit: cover crops to it, exactly like a native camera
        // app — so any inline ratio from a previous (desktop) layout must be
        // cleared, letting the CSS `aspect-ratio: auto` rule take over.
        if (viewfinder.style.aspectRatio) {
            viewfinder.style.aspectRatio = "";
        }
        return;
    }

    // Desktop/tablet boxed preview: match the box to the camera's real aspect
    // ratio instead of a hardcoded landscape shape, so a portrait stream
    // isn't crammed into (and cropped by) a fixed 4:3 container.
    const aspectRatio = `${width} / ${height}`;
    if (viewfinder.style.aspectRatio !== aspectRatio) {
        viewfinder.style.aspectRatio = aspectRatio;
    }
}

function createKernel(values) {
    return cv.matFromArray(3, 3, cv.CV_32F, values);
}

// Builds a 256x1 3-channel LUT interpolating linearly between color stops.
// stops: [{ t: 0..1, rgb: [r,g,b] }, ...] sorted by t.
function buildGradientLut(stops) {
    const data = new Uint8Array(256 * 3);
    for (let i = 0; i < 256; i += 1) {
        const t = i / 255;
        let lower = stops[0];
        let upper = stops[stops.length - 1];
        for (let s = 0; s < stops.length - 1; s += 1) {
            if (t >= stops[s].t && t <= stops[s + 1].t) {
                lower = stops[s];
                upper = stops[s + 1];
                break;
            }
        }
        const span = upper.t - lower.t || 1;
        const localT = (t - lower.t) / span;
        for (let c = 0; c < 3; c += 1) {
            const value = lower.rgb[c] + (upper.rgb[c] - lower.rgb[c]) * localT;
            data[i * 3 + c] = Math.max(0, Math.min(255, Math.round(value)));
        }
    }
    return cv.matFromArray(256, 1, cv.CV_8UC3, Array.from(data));
}

function buildThermalLut() {
    return buildGradientLut([
        { t: 0.0, rgb: [5, 5, 20] },
        { t: 0.25, rgb: [90, 0, 120] },
        { t: 0.5, rgb: [200, 20, 60] },
        { t: 0.75, rgb: [255, 140, 0] },
        { t: 1.0, rgb: [255, 240, 150] },
    ]);
}

function buildDuotoneLut() {
    return buildGradientLut([
        { t: 0.0, rgb: DUOTONE_SHADOW },
        { t: 1.0, rgb: DUOTONE_HIGHLIGHT },
    ]);
}

function cleanupMatList(mats) {
    mats.forEach((mat) => {
        if (mat && typeof mat.delete === "function") {
            mat.delete();
        }
    });
}

// Maps 0-100 intensity to an odd kernel size between min and max (inclusive-ish).
function intensityToOddKernel(min, max, intensity) {
    let value = Math.round(min + ((max - min) * intensity) / 100);
    if (value % 2 === 0) {
        value += 1;
    }
    return Math.max(1, value);
}

function intensityToAlpha(intensity) {
    return Math.max(0, Math.min(1, intensity / 100));
}

function blend(mats, matA, alphaA, matB, alphaB) {
    const blended = new cv.Mat();
    mats.push(blended);
    cv.addWeighted(matA, alphaA, matB, alphaB, 0, blended);
    return blended;
}

function applyGrayscale(mats, sourceRgba, intensity) {
    const grayscale = new cv.Mat();
    mats.push(grayscale);
    cv.cvtColor(sourceRgba, grayscale, cv.COLOR_RGBA2GRAY);

    const grayRgba = new cv.Mat();
    mats.push(grayRgba);
    cv.cvtColor(grayscale, grayRgba, cv.COLOR_GRAY2RGBA);

    const alpha = intensityToAlpha(intensity);
    return blend(mats, grayRgba, alpha, sourceRgba, 1 - alpha);
}

function applySepia(mats, sourceRgb, intensity) {
    const sepiaRgb = new cv.Mat();
    mats.push(sepiaRgb);
    cv.transform(sourceRgb, sepiaRgb, state.kernels.sepia);

    const alpha = intensityToAlpha(intensity);
    return blend(mats, sepiaRgb, alpha, sourceRgb, 1 - alpha);
}

function applyDuotone(mats, sourceRgb, gray3ch, intensity) {
    const duotoneRgb = new cv.Mat();
    mats.push(duotoneRgb);
    // cv.LUT requires the lookup table's channel count to match the source's,
    // so the grayscale base is replicated to 3 channels before the lookup.
    cv.LUT(gray3ch, state.kernels.duotoneLut, duotoneRgb);

    const alpha = intensityToAlpha(intensity);
    return blend(mats, duotoneRgb, alpha, sourceRgb, 1 - alpha);
}

function applyThermal(mats, sourceRgb, gray3ch, intensity) {
    const thermalRgb = new cv.Mat();
    mats.push(thermalRgb);
    cv.LUT(gray3ch, state.kernels.thermalLut, thermalRgb);

    const alpha = intensityToAlpha(intensity);
    return blend(mats, thermalRgb, alpha, sourceRgb, 1 - alpha);
}

function applyBlur(mats, sourceRgba, intensity) {
    const size = intensityToOddKernel(3, 41, intensity);
    const blurred = new cv.Mat();
    mats.push(blurred);
    cv.GaussianBlur(sourceRgba, blurred, new cv.Size(size, size), 0, 0, cv.BORDER_DEFAULT);
    return blurred;
}

function applySharpen(mats, sourceRgba, intensity) {
    const sharpened = new cv.Mat();
    mats.push(sharpened);
    cv.filter2D(sourceRgba, sharpened, -1, state.kernels.sharpen);

    const alpha = intensityToAlpha(intensity);
    return blend(mats, sharpened, alpha, sourceRgba, 1 - alpha);
}

function applyPencilSketch(mats, sourceRgba, grayForLut, intensity) {
    const blurSize = intensityToOddKernel(7, 45, intensity);

    const inverted = new cv.Mat();
    mats.push(inverted);
    cv.bitwise_not(grayForLut, inverted);

    const blurred = new cv.Mat();
    mats.push(blurred);
    cv.GaussianBlur(inverted, blurred, new cv.Size(blurSize, blurSize), 0, 0, cv.BORDER_DEFAULT);

    const sketch = new cv.Mat();
    mats.push(sketch);
    cv.divide(grayForLut, blurred, sketch, 256);

    const pencilSketch = new cv.Mat();
    mats.push(pencilSketch);
    cv.bitwise_and(sketch, sketch, pencilSketch);
    return pencilSketch;
}

function applyCartoonify(mats, sourceRgb, grayForLut, intensity) {
    const d = Math.round(5 + (intensity / 100) * 8);
    const sigma = 30 + intensity * 1.1;

    const smoothed = new cv.Mat();
    mats.push(smoothed);
    cv.bilateralFilter(sourceRgb, smoothed, d, sigma, sigma, cv.BORDER_DEFAULT);

    const edges = new cv.Mat();
    mats.push(edges);
    const low = Math.max(20, 90 - intensity * 0.5);
    cv.Canny(grayForLut, edges, low, low + 70);

    const dilated = new cv.Mat();
    mats.push(dilated);
    const kernel = cv.Mat.ones(2, 2, cv.CV_8U);
    mats.push(kernel);
    cv.dilate(
        edges,
        dilated,
        kernel,
        new cv.Point(-1, -1),
        1,
        cv.BORDER_CONSTANT,
        cv.morphologyDefaultBorderValue()
    );

    const edgeMask = new cv.Mat();
    mats.push(edgeMask);
    cv.bitwise_not(dilated, edgeMask);

    const cartoon = new cv.Mat();
    mats.push(cartoon);
    cv.bitwise_and(smoothed, smoothed, cartoon, edgeMask);
    return cartoon;
}

function applyNeonEdges(mats, grayForLut, intensity) {
    const low = Math.max(10, 130 - intensity);
    const edges = new cv.Mat();
    mats.push(edges);
    cv.Canny(grayForLut, edges, low, low + 80);

    const zeros = cv.Mat.zeros(edges.rows, edges.cols, cv.CV_8U);
    mats.push(zeros);

    const neonRgb = new cv.Mat();
    mats.push(neonRgb);
    const planes = new cv.MatVector();
    planes.push_back(zeros);
    planes.push_back(edges);
    planes.push_back(edges);
    cv.merge(planes, neonRgb);
    planes.delete();
    return neonRgb;
}

function applyPixelate(mats, sourceRgba, intensity) {
    const blockSize = Math.round(3 + (intensity / 100) * 34);
    const smallWidth = Math.max(4, Math.round(sourceRgba.cols / blockSize));
    const smallHeight = Math.max(4, Math.round(sourceRgba.rows / blockSize));

    const small = new cv.Mat();
    mats.push(small);
    cv.resize(sourceRgba, small, new cv.Size(smallWidth, smallHeight), 0, 0, cv.INTER_LINEAR);

    const pixelated = new cv.Mat();
    mats.push(pixelated);
    cv.resize(small, pixelated, new cv.Size(sourceRgba.cols, sourceRgba.rows), 0, 0, cv.INTER_NEAREST);
    return pixelated;
}

// Unlike every other filter, this one has memory: it keeps a persistent
// accumulator Mat across frames instead of deriving output from the current
// frame alone, so motion leaves a decaying ghost trail behind it.
function applyLightTrail(mats, sourceRgba, intensity) {
    if (
        !state.trailAccumulator ||
        state.trailAccumulator.rows !== sourceRgba.rows ||
        state.trailAccumulator.cols !== sourceRgba.cols
    ) {
        if (state.trailAccumulator) {
            state.trailAccumulator.delete();
        }
        state.trailAccumulator = sourceRgba.clone();
    }

    const decay = 0.05 + (intensity / 100) * 0.9;
    const newWeight = 1 - decay;

    const blended = new cv.Mat();
    mats.push(blended);
    cv.addWeighted(state.trailAccumulator, decay, sourceRgba, newWeight, 0, blended);

    state.trailAccumulator.delete();
    state.trailAccumulator = blended.clone();

    return blended;
}

function applyVhsGlitch(mats, sourceRgb, intensity) {
    const shift = Math.round(2 + (intensity / 100) * 16);
    const size = new cv.Size(sourceRgb.cols, sourceRgb.rows);

    const planes = new cv.MatVector();
    cv.split(sourceRgb, planes);
    const rChannel = planes.get(0);
    const gChannel = planes.get(1);
    const bChannel = planes.get(2);
    mats.push(rChannel, gChannel, bChannel);

    const shiftRight = cv.matFromArray(2, 3, cv.CV_32F, [1, 0, shift, 0, 1, 0]);
    mats.push(shiftRight);
    const shiftLeft = cv.matFromArray(2, 3, cv.CV_32F, [1, 0, -shift, 0, 1, 0]);
    mats.push(shiftLeft);

    const rShifted = new cv.Mat();
    mats.push(rShifted);
    cv.warpAffine(
        rChannel,
        rShifted,
        shiftRight,
        size,
        cv.INTER_LINEAR,
        cv.BORDER_REPLICATE,
        new cv.Scalar()
    );

    const bShifted = new cv.Mat();
    mats.push(bShifted);
    cv.warpAffine(
        bChannel,
        bShifted,
        shiftLeft,
        size,
        cv.INTER_LINEAR,
        cv.BORDER_REPLICATE,
        new cv.Scalar()
    );

    const merged = new cv.Mat();
    mats.push(merged);
    const mergedPlanes = new cv.MatVector();
    mergedPlanes.push_back(rShifted);
    mergedPlanes.push_back(gChannel);
    mergedPlanes.push_back(bShifted);
    cv.merge(mergedPlanes, merged);
    mergedPlanes.delete();
    planes.delete();

    const noise = new cv.Mat(merged.rows, merged.cols, merged.type());
    mats.push(noise);
    const grain = 4 + intensity * 0.18;
    cv.randu(noise, new cv.Scalar(0, 0, 0), new cv.Scalar(grain, grain, grain));

    const glitchy = new cv.Mat();
    mats.push(glitchy);
    cv.add(merged, noise, glitchy);
    return glitchy;
}

function computeFilteredMat(matsToDelete, sourceRgba, filterName, intensity) {
    let sourceRgb = null;
    let grayForLut = null;
    let gray3ch = null;
    const ensureRgb = () => {
        if (!sourceRgb) {
            sourceRgb = new cv.Mat();
            matsToDelete.push(sourceRgb);
            cv.cvtColor(sourceRgba, sourceRgb, cv.COLOR_RGBA2RGB);
        }
        return sourceRgb;
    };
    const ensureGray = () => {
        if (!grayForLut) {
            grayForLut = new cv.Mat();
            matsToDelete.push(grayForLut);
            cv.cvtColor(sourceRgba, grayForLut, cv.COLOR_RGBA2GRAY);
        }
        return grayForLut;
    };
    // cv.LUT needs the lookup table's channel count to match the source's, so
    // color LUTs (duotone/thermal) are applied against a 3-channel replicated gray.
    const ensureGray3ch = () => {
        if (!gray3ch) {
            gray3ch = new cv.Mat();
            matsToDelete.push(gray3ch);
            cv.cvtColor(ensureGray(), gray3ch, cv.COLOR_GRAY2RGB);
        }
        return gray3ch;
    };

    switch (filterName) {
        case "original":
            return sourceRgba;
        case "grayscale":
            return applyGrayscale(matsToDelete, sourceRgba, intensity);
        case "sepia":
            return applySepia(matsToDelete, ensureRgb(), intensity);
        case "duotone":
            return applyDuotone(matsToDelete, ensureRgb(), ensureGray3ch(), intensity);
        case "thermal":
            return applyThermal(matsToDelete, ensureRgb(), ensureGray3ch(), intensity);
        case "blur":
            return applyBlur(matsToDelete, sourceRgba, intensity);
        case "sharpen":
            return applySharpen(matsToDelete, sourceRgba, intensity);
        case "pencilSketch":
            return applyPencilSketch(matsToDelete, sourceRgba, ensureGray(), intensity);
        case "cartoonify":
            return applyCartoonify(matsToDelete, ensureRgb(), ensureGray(), intensity);
        case "neonEdges":
            return applyNeonEdges(matsToDelete, ensureGray(), intensity);
        case "pixelate":
            return applyPixelate(matsToDelete, sourceRgba, intensity);
        case "lightTrail":
            return applyLightTrail(matsToDelete, sourceRgba, intensity);
        case "vhsGlitch":
            return applyVhsGlitch(matsToDelete, ensureRgb(), intensity);
        default:
            return sourceRgba;
    }
}

function updateFpsReadout(timestamp) {
    if (!state.fps.lastUpdate) {
        state.fps.lastUpdate = timestamp;
    }
    state.fps.frameCount += 1;
    const elapsed = timestamp - state.fps.lastUpdate;
    if (elapsed >= 500) {
        const fps = Math.round((state.fps.frameCount * 1000) / elapsed);
        fpsReadout.textContent = `${fps} fps`;
        state.fps.frameCount = 0;
        state.fps.lastUpdate = timestamp;
    }
}

// Samples the source frame onto a tiny offscreen canvas (letting the browser's
// own downscale do the per-cell averaging), then draws one glyph per cell onto
// the output canvas, colored from that cell's sampled RGB. No cv.Mat involved.
function renderAsciiFrame(intensity) {
    const cellSize = Math.round(ASCII_MAX_CELL - ((ASCII_MAX_CELL - ASCII_MIN_CELL) * intensity) / 100);
    const stepX = Math.max(1, Math.round(cellSize * ASCII_CHAR_ASPECT));
    const stepY = cellSize;
    const cols = Math.max(1, Math.floor(outputCanvas.width / stepX));
    const rows = Math.max(1, Math.floor(outputCanvas.height / stepY));

    if (!state.asciiSampleCanvas) {
        state.asciiSampleCanvas = document.createElement("canvas");
    }
    const sampleCanvas = state.asciiSampleCanvas;
    if (sampleCanvas.width !== cols || sampleCanvas.height !== rows) {
        sampleCanvas.width = cols;
        sampleCanvas.height = rows;
    }

    const sampleContext = sampleCanvas.getContext("2d", { willReadFrequently: true });
    sampleContext.drawImage(sourceCanvas, 0, 0, sourceCanvas.width, sourceCanvas.height, 0, 0, cols, rows);
    const { data } = sampleContext.getImageData(0, 0, cols, rows);

    const outputContext = outputCanvas.getContext("2d");
    outputContext.fillStyle = "#000";
    outputContext.fillRect(0, 0, outputCanvas.width, outputCanvas.height);
    outputContext.font = `${cellSize}px ${ASCII_FONT_FAMILY}`;
    outputContext.textBaseline = "top";

    for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
            const pixelIndex = (row * cols + col) * 4;
            const r = data[pixelIndex];
            const g = data[pixelIndex + 1];
            const b = data[pixelIndex + 2];
            const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
            const char = ASCII_RAMP[Math.floor((luminance / 255) * (ASCII_RAMP.length - 1))];
            if (char === " ") {
                continue;
            }

            const boostedR = Math.min(255, r * 1.15 + 10);
            const boostedG = Math.min(255, g * 1.15 + 10);
            const boostedB = Math.min(255, b * 1.15 + 10);
            outputContext.fillStyle = `rgb(${boostedR}, ${boostedG}, ${boostedB})`;
            outputContext.fillText(char, col * stepX, row * stepY);
        }
    }
}

function renderFrame(timestamp) {
    state.animationFrameId = window.requestAnimationFrame(renderFrame);

    if (!state.openCvReady || !state.stream || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        return;
    }

    ensureCanvasesMatchVideo();
    updateFpsReadout(timestamp || performance.now());

    const context = sourceCanvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(video, 0, 0, sourceCanvas.width, sourceCanvas.height);

    if (state.comparing) {
        const compareContext = compareCanvas.getContext("2d");
        compareContext.drawImage(video, 0, 0, compareCanvas.width, compareCanvas.height);
    }

    if (state.activeFilter === "ascii") {
        try {
            renderAsciiFrame(state.intensity);
            state.loggedFilterError = false;
        } catch (error) {
            if (!state.loggedFilterError) {
                console.error("ASCII render failed, showing raw frame instead.", error);
                setStatus("ASCII render hit an error — showing the raw frame. See console for details.");
                state.loggedFilterError = true;
            }
            outputCanvas.getContext("2d").drawImage(sourceCanvas, 0, 0);
        }
        return;
    }

    const matsToDelete = [];
    const sourceRgba = cv.imread(sourceCanvas);
    matsToDelete.push(sourceRgba);

    try {
        const displayMat = computeFilteredMat(matsToDelete, sourceRgba, state.activeFilter, state.intensity);
        cv.imshow(outputCanvas, displayMat);
        state.loggedFilterError = false;
    } catch (error) {
        if (!state.loggedFilterError) {
            console.error("Filter processing failed, showing original frame instead.", error);
            setStatus("That filter hit an error — showing the original frame. See console for details.");
            state.loggedFilterError = true;
        }
        cv.imshow(outputCanvas, sourceRgba);
    } finally {
        cleanupMatList(matsToDelete);
    }
}

async function startCamera() {
    if (state.stream) {
        return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus("This browser does not support camera access through getUserMedia().");
        return;
    }

    try {
        setStatus("Requesting camera access...");
        const constraints = {
            audio: false,
            video: {
                facingMode: "user",
                // Equal ideal width/height avoids biasing the browser toward a
                // landscape stream — phones will still return their natural
                // portrait frame, which the viewfinder now adapts to.
                width: { ideal: 720 },
                height: { ideal: 720 },
            },
        };

        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        state.stream = stream;
        video.srcObject = stream;
        await video.play();

        ensureCanvasesMatchVideo();
        setControlsEnabled(true);
        viewfinder.classList.add("streaming");
        setStatus(`Camera ready. ${FILTERS[state.activeFilter]} is active.`);

        if (!state.animationFrameId) {
            renderFrame();
        }
    } catch (error) {
        console.error(error);
        setStatus(
            error && error.name === "NotAllowedError"
                ? "Camera access was blocked. Allow camera permission and try again."
                : "Unable to start the camera. Check browser permissions and hardware support."
        );
    }
}

function downloadSnapshot() {
    if (!state.stream) {
        setStatus("Start the camera before saving a frame.");
        return;
    }

    outputCanvas.toBlob((blob) => {
        if (!blob) {
            setStatus("Snapshot failed. Try again after the next frame renders.");
            return;
        }

        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = `chroma-booth-${state.activeFilter}-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 0);
        setStatus("Frame saved as PNG.");
    }, "image/png");
}

function toggleMirror() {
    state.mirrored = !state.mirrored;
    viewfinder.classList.toggle("mirrored", state.mirrored);
    mirrorToggle.setAttribute("aria-pressed", String(state.mirrored));
}

function toggleCompare() {
    state.comparing = !state.comparing;
    viewfinder.classList.toggle("comparing", state.comparing);
    compareToggle.setAttribute("aria-pressed", String(state.comparing));
}

function handleIntensityChange() {
    state.intensity = Number(intensitySlider.value);
    intensityValue.textContent = String(state.intensity);
}

function cleanup() {
    if (state.animationFrameId) {
        window.cancelAnimationFrame(state.animationFrameId);
        state.animationFrameId = null;
    }

    if (state.stream) {
        state.stream.getTracks().forEach((track) => track.stop());
        state.stream = null;
    }

    cleanupMatList([
        state.kernels.sepia,
        state.kernels.sharpen,
        state.kernels.duotoneLut,
        state.kernels.thermalLut,
    ]);
    state.kernels.sepia = null;
    state.kernels.sharpen = null;
    state.kernels.duotoneLut = null;
    state.kernels.thermalLut = null;

    if (state.trailAccumulator) {
        state.trailAccumulator.delete();
        state.trailAccumulator = null;
    }
}

function initializeOpenCvAssets() {
    if (typeof cv === "undefined" || typeof cv.matFromArray !== "function") {
        return;
    }

    state.kernels.sepia = createKernel(SEPIA_MATRIX_VALUES);
    state.kernels.sharpen = createKernel(SHARPEN_KERNEL_VALUES);
    state.kernels.duotoneLut = buildDuotoneLut();
    state.kernels.thermalLut = buildThermalLut();
    state.openCvReady = true;
    setStatus("OpenCV.js is ready. Click Start Camera to begin.");

    if (state.stream && !state.animationFrameId) {
        renderFrame();
    }
}

function boot() {
    syncFilterButtons();
    setControlsEnabled(false);
    intensityValue.textContent = String(state.intensity);

    filterButtons.forEach((button) => {
        button.addEventListener("click", () => setActiveFilter(button.dataset.filter));
    });

    startButton.addEventListener("click", startCamera);
    snapshotButton.addEventListener("click", downloadSnapshot);
    mirrorToggle.addEventListener("click", toggleMirror);
    compareToggle.addEventListener("click", toggleCompare);
    intensitySlider.addEventListener("input", handleIntensityChange);

    window.addEventListener("beforeunload", cleanup);

    if (typeof cv === "undefined") {
        setStatus("OpenCV.js failed to load. Check your network connection and reload the page.");
        return;
    }

    if (cv.Mat && typeof cv.matFromArray === "function") {
        initializeOpenCvAssets();
        return;
    }

    cv.onRuntimeInitialized = initializeOpenCvAssets;
}

boot();
