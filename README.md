# Chroma Booth

![Chroma Booth preview](screenshots/app-preview.png)

A single-page, fully client-side camera effects app built with plain HTML, CSS, vanilla JavaScript, and OpenCV.js from the official OpenCV CDN.

It runs entirely in the browser, needs no backend, no API keys, no npm install, and no build step. That makes it a good fit for free static hosting such as GitHub Pages.

## What it does

- Requests camera access with `getUserMedia()`.
- Streams the live camera feed into a hidden `<video>` element.
- Copies each frame into a `<canvas>` on every animation frame with `requestAnimationFrame()`.
- Applies a live filter using OpenCV.js and draws the processed frame to the visible preview canvas.
- Lets an **intensity dial** (0–100) drive each filter's underlying parameters in real time — a filter isn't just on/off, it's tunable.
- Offers a **before/after compare view** that splits the preview so you can drag your attention between the raw and filtered halves.
- Offers a **mirror toggle** for a natural selfie-view flip.
- Shows a **live FPS readout**, since this is fundamentally a WebAssembly performance demo.
- Exports the current filtered frame as a PNG snapshot.

### Filters

| Filter        | What the intensity dial controls                                        |
| ------------- | ----------------------------------------------------------------------- |
| Original      | —                                                                      |
| Grayscale     | Blend amount between color and full desaturation                        |
| Sepia         | Blend amount between color and full sepia tone                          |
| Duotone       | Blend amount toward a navy → magenta duotone map                       |
| Thermal       | Blend amount toward a black → purple → orange → pale-yellow heat map |
| Blur          | Gaussian kernel size                                                    |
| Sharpen       | Blend amount between original and fully sharpened                       |
| Pencil Sketch | Shading softness (blur size feeding the dodge blend)                    |
| Cartoonify    | Edge sensitivity and bilateral-filter smoothing strength                |
| ASCII Render  | Character cell size — higher intensity means smaller cells, more detail |
| Neon Edges    | Edge sensitivity of the cyan Canny outline                              |
| Pixelate      | Mosaic block size                                                       |
| Light Trail   | How slowly the ghost trail decays between frames                        |
| VHS Glitch    | RGB channel-shift distance and noise amount                             |

Light Trail is the one filter with memory: it blends each new frame into a persistent accumulator `Mat` instead of transforming the current frame in isolation, so motion leaves a fading trail behind it. The accumulator lives in `state.trailAccumulator` and is freed when the camera stops.

ASCII Render is the one filter that skips OpenCV entirely. It samples the frame onto a tiny offscreen canvas (letting the browser's own image downscaling average each cell), then draws one colored monospace character per cell straight onto the output canvas with the 2D Canvas API instead of a `cv.Mat`.

## File structure

- [index.html](index.html) sets up the page, loads OpenCV.js from the official CDN, and wires in the app script and stylesheet.
- [style.css](style.css) handles the responsive "contact sheet" layout and booth-viewfinder styling.
- [script.js](script.js) contains the camera pipeline, all filter implementations, the intensity-mapping logic, compare/mirror/FPS features, snapshot download, and OpenCV memory cleanup.

## How the pieces fit together

1. The user clicks **Start Camera**.
2. `getUserMedia()` opens the camera stream.
3. The hidden video element receives the live stream.
4. On every animation frame, the current video frame is drawn to a source canvas.
5. OpenCV.js reads that canvas into a `cv.Mat` and applies the selected filter at the current intensity.
6. The filtered `cv.Mat` is rendered to the visible output canvas.
7. Every `cv.Mat` created during the frame is explicitly deleted so memory does not leak over time.

## Local usage

Because this is a static site, you can open the files through GitHub Pages after deployment. For local editing, just open the folder in VS Code. The camera will work on GitHub Pages, any other secure HTTPS host, or `localhost`.

## Deploy to GitHub Pages for free

1. Create a new GitHub repository.
2. Put these files in the repository root:
   - `index.html`
   - `style.css`
   - `script.js`
   - `README.md`
3. Commit and push the files to GitHub.
4. Open the repository on GitHub and go to **Settings**.
5. Select **Pages** in the left sidebar.
6. Under **Build and deployment**, choose **Deploy from a branch**.
7. Pick the branch that contains the files, usually `main`.
8. Set the folder to `/ (root)`.
9. Save the settings.
10. Wait for GitHub Pages to publish the site.

Your live URL will follow this pattern:

`https://<your-github-username>.github.io/<repository-name>/`

## Known limitations and trade-offs

- Camera access only works on secure origins, so use GitHub Pages, another HTTPS host, or `localhost` for testing.
- Cartoonify, Neon Edges, and VHS Glitch are real-time approximations, not production-grade stylization.
- Frame rate depends on camera resolution, device speed, and the active filter; heavier filters (Cartoonify, VHS Glitch, Thermal) cost more per frame than simple ones (Grayscale, Blur). Watch the on-screen FPS readout.
- OpenCV.js is loaded from the official CDN, so the first load depends on network access to that script.
- Snapshot downloads capture the current filtered canvas frame, so wait for the preview to settle after switching filters before saving.
