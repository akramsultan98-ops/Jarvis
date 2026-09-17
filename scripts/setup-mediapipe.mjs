// Self-hosts the MediaPipe WASM runtime and hand landmark model so hand tracking
// runs fully on-device with no third-party CDN at runtime.
import { cpSync, existsSync, mkdirSync, createWriteStream, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { get } from "node:https";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const wasmSrc = join(root, "node_modules", "@mediapipe", "tasks-vision", "wasm");
const wasmDst = join(root, "public", "mediapipe");
const modelDst = join(root, "public", "models", "hand_landmarker.task");
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

if (existsSync(wasmSrc)) {
  mkdirSync(wasmDst, { recursive: true });
  cpSync(wasmSrc, wasmDst, { recursive: true });
  // ESM bundle for the off-main-thread tracking worker (public/workers/hand-landmarker.js).
  cpSync(join(wasmSrc, "..", "vision_bundle.mjs"), join(wasmDst, "vision_bundle.mjs"));
  console.log("[setup] MediaPipe wasm + ESM bundle copied to public/mediapipe");
}

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
        res.resume();
        return resolve(download(res.headers.location, dest, redirects + 1));
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      mkdirSync(dirname(dest), { recursive: true });
      const file = createWriteStream(dest);
      res.pipe(file);
      file.on("finish", () => file.close(resolve));
      file.on("error", reject);
    }).on("error", reject);
  });
}

if (!existsSync(modelDst) || statSync(modelDst).size < 1_000_000) {
  try {
    await download(MODEL_URL, modelDst);
    console.log("[setup] Hand landmark model downloaded to public/models");
  } catch (err) {
    console.warn("[setup] Could not download model; the app will fall back to the Google CDN.", err.message);
  }
}
