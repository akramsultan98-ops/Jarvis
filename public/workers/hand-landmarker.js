// JARVIS Air — off-main-thread hand landmark detection (module worker).
//
// The page transfers a ReadableStream<VideoFrame> (MediaStreamTrackProcessor) here. Frames are read and detected
// in this worker, so MediaPipe's GPU readback never blocks page rendering, cursor animation or React. The
// processor buffers a single frame, so when detection is slower than the camera the newest frame is processed
// instead of building a queue.
//
// Served as a static file (not bundled) because the MediaPipe ESM bundle uses import.meta, which bundlers'
// classic-worker output cannot load. Message types are documented in src/lib/tracking/workerTracker.ts.

let HandLandmarker = null;
let FilesetResolver = null;
let landmarker = null;
let generation = 0;
let reader = null;
let lastTs = 0;
// frame.timestamp (µs, capture clock) → performance.now() offset, estimated from the fastest-delivered frame.
let clockOffset = null;

const post = (msg) => self.postMessage(msg);

async function create(bundleUrl, wasmBase, modelUrl, numHands, c) {
  if (!HandLandmarker) ({ HandLandmarker, FilesetResolver } = await import(bundleUrl));
  const fileset = await FilesetResolver.forVisionTasks(wasmBase, true);
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: modelUrl, delegate },
    runningMode: "VIDEO",
    numHands,
    minHandDetectionConfidence: c.detection,
    minHandPresenceConfidence: c.presence,
    minTrackingConfidence: c.tracking,
  });
  try {
    return { lm: await HandLandmarker.createFromOptions(fileset, options("GPU")), delegate: "GPU" };
  } catch {
    return { lm: await HandLandmarker.createFromOptions(fileset, options("CPU")), delegate: "CPU" };
  }
}

async function readLoop(readable, session, gen) {
  const r = readable.getReader();
  reader = r;
  clockOffset = null;
  try {
    while (gen === generation) {
      const { value: frame, done } = await r.read();
      if (done || !frame) break;
      if (gen !== generation || !landmarker) {
        frame.close();
        break;
      }
      const readT = performance.now();
      const tsMs = frame.timestamp / 1000;
      const offset = readT - tsMs;
      // Track the minimum delivery delay; allow slow upward drift so clock skew cannot accumulate.
      clockOffset = clockOffset === null ? offset : Math.min(offset, clockOffset + 0.05);
      const captureT = tsMs + clockOffset;

      let result = null;
      const t0 = performance.now();
      try {
        const ts = Math.max(lastTs + 1, t0);
        lastTs = ts;
        result = landmarker.detectForVideo(frame, ts);
      } catch {
        result = null;
      } finally {
        frame.close();
      }
      const t1 = performance.now();
      post({
        type: "result",
        session,
        landmarks: (result?.landmarks ?? []).map((hand) => hand.map((p) => ({ x: p.x, y: p.y, z: p.z }))),
        handedness: (result?.handedness ?? []).map((h) => ({ label: h[0]?.categoryName ?? "", score: h[0]?.score ?? 0 })),
        captureEpoch: performance.timeOrigin + captureT,
        readyEpoch: performance.timeOrigin + t1,
        detectMs: t1 - t0,
      });
    }
  } catch {
    /* stream cancelled */
  } finally {
    if (gen === generation) post({ type: "ended", session });
  }
}

self.onmessage = async (event) => {
  const msg = event.data;
  switch (msg.type) {
    case "init": {
      if (landmarker) {
        post({ type: "ready", delegate: self.__delegate ?? "GPU" });
        return;
      }
      try {
        const localOk = await fetch(msg.modelUrl, { method: "HEAD" })
          .then((r) => r.ok)
          .catch(() => false);
        const { lm, delegate } = localOk
          ? await create(msg.bundleUrl, msg.wasmBase, msg.modelUrl, msg.numHands, msg.confidence)
          : await create(msg.fallbackBundleUrl, msg.fallbackWasmBase, msg.fallbackModelUrl, msg.numHands, msg.confidence);
        landmarker = lm;
        self.__delegate = delegate;
        post({ type: "ready", delegate });
      } catch (err) {
        post({ type: "error", message: (err && err.message) || String(err) });
      }
      return;
    }
    case "stream": {
      const gen = ++generation;
      void readLoop(msg.readable, msg.session, gen);
      return;
    }
    case "options": {
      if (!landmarker) return;
      await landmarker
        .setOptions({
          numHands: msg.numHands,
          minHandDetectionConfidence: msg.confidence.detection,
          minHandPresenceConfidence: msg.confidence.presence,
          minTrackingConfidence: msg.confidence.tracking,
        })
        .catch(() => {});
      return;
    }
    case "stop": {
      generation++;
      const r = reader;
      reader = null;
      if (r) await r.cancel().catch(() => {});
      return;
    }
  }
};
